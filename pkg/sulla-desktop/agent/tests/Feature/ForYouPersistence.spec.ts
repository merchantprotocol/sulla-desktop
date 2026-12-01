// SPDX-License-Identifier: GPL-2.0-or-later
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PostgresAgentInboxRepository } from '../../app/Repositories/PostgresAgentInboxRepository';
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
  it('atomically stores the full late answer envelope and the server settlement time', async() => {
    // risk: data accuracy — options, multi-select and explicit Other text must survive the durable handoff.
    const options = [{ label: 'B', description: 'Second option' }, { label: 'A', description: 'First option' }];
    const questions = [{ question: 'What should ship?\nConsider both regions.', header: 'Rollout', options, multiSelect: true }];
    const record = question('context', 'context-root', { questions });
    await insert(record);
    const actor = { kind: 'human' as const };
    const time = 1733000000000;
    const handler = new LateDecisionAnswerHandler(decisions, { find: async id => ({ id }) },
      { send: async() => true }, undefined, () => time);
    const text = 'A\n[untrusted text]';
    const selection = { choices: ['A', 'B'], freeText: text };
    const answers = [{ question: questions[0].question, selected: ['A', 'B', text], selection }];
    await expect(handler.handle({ ...record, answeredBy: actor }, {
      id: record.id, conversationId: record.conversationId, action: 'answered', answers,
    })).resolves.toMatchObject({ settled: true });
    const [message] = await db.query("SELECT body FROM agent_inbox_messages WHERE message_id='decision-answer:context'");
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
    await insert(record);
    const handler = new LateDecisionAnswerHandler(decisions, { find: async id => ({ id }) }, { send: async() => true });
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
    await insert(record);
    const handler = new LateDecisionAnswerHandler(decisions, { find: async id => ({ id }) }, { send: async() => true });
    const service = new DecisionService(handler, { pendingDecisions: decisions });
    const response = { id: record.id, conversationId: record.conversationId, action: 'answered' as const };
    await expect(handler.handle(record, { ...response, answers })).resolves.toMatchObject({ settled: true });
    const messageId = `decision-answer:${ record.id }`;
    const [original] = await db.query('SELECT body,sender,kind FROM agent_inbox_messages WHERE message_id=$1', [messageId]);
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
    await insert(record);
    const settledAt = 1733000000000;
    const handler = new LateDecisionAnswerHandler(decisions, { find: async id => ({ id }) }, { send: async() => true }, undefined, () => settledAt);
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
  });

  it('records a fresh settlement when an interrupted inbox row has no saved answer', async() => {
    // risk: data accuracy — the first real answer must not inherit incomplete settlement metadata.
    const record = question('interrupted-no-answer', 'interrupted-no-answer-root', { answerDelivery: 'interrupted', settledAt: 3 });
    await insert(record);
    const settledAt = 1733000000000;
    const handler = new LateDecisionAnswerHandler(decisions, { find: async id => ({ id }) }, { send: async() => true }, undefined, () => settledAt);
    const service = new DecisionService(handler, { pendingDecisions: decisions });
    const answers = [{ question: 'Choose?', selected: ['A'] }];
    const actor = { kind: 'human' as const };
    await expect(service.resolveAs(actor, { id: record.id, conversationId: record.conversationId, action: 'answered', answers }))
      .resolves.toMatchObject({ settled: true });
    expect(await decisions.findById(record.id)).toMatchObject({ answers, answeredBy: actor, settledAt, answerDelivery: 'queued' });
  });

  it('restores an abandoned answer without replaying it, and fences an explicit retry', async() => {
    const record = question('interrupted', 'interrupted-root'); await insert(record);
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
  it.each(['numbered', 'legacy'] as const)('rejects a delayed %s retry after a newer attempt has also been interrupted', async(previous) => {
    // risk: duplicate delivery — a delayed request must not reopen the mailbox after a newer attempt fails.
    const record = question(`retry-race-${ previous }`, `retry-race-root-${ previous }`);
    const answers = [{ question: 'Choose?', selected: ['A'] }];
    const messageId = `decision-answer:${ record.id }`;
    const response = { id: record.id, conversationId: record.conversationId, action: 'answered' as const, answers };
    let wakes = 0;
    const handler = new LateDecisionAnswerHandler(decisions, { find: async id => ({ id }) }, { send: async() => { wakes++; return true } });
    await insert(record);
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
  it('rolls back the decision if its matching inbox row cannot be stored', async() => {
    const record = question('bad-channel', 'failure-root', { channel: null }); await insert(record);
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

});
