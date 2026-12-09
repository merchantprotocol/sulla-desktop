// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import { PostgresConnection } from '@sulla/foundation/postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentJobRepository } from '../../../app/Repositories/AgentJobRepository';
import { PendingDecisionRepository } from '../../../repositories/PendingDecisionRepository';
import { DecisionRouteResolver } from '../../../services/DecisionRouteResolver';
import { DecisionService } from '../../../services/DecisionService';
import { LateDecisionAnswerHandler } from '../../../services/LateDecisionAnswerHandler';
import { TestDatabase } from '../../Support/TestDatabase';

import type { DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';

const postgresSuite = TestDatabase.available() ? describe : describe.skip;
const database = new TestDatabase();

postgresSuite('LateDecisionAnswerHandler delegated graph origin against PostgreSQL', () => {
  let repository: PendingDecisionRepository;
  let jobs: AgentJobRepository;

  beforeAll(async() => {
    await database.initialize();
    repository = new PendingDecisionRepository({ query: async(sql, params) => database.query(sql, params) as any });
    jobs = new AgentJobRepository(new PostgresConnection({ async query<T>(sql: string, bindings?: readonly unknown[]) {
      const rows = await database.query<T & Record<string, unknown>>(sql, [...(bindings ?? [])]);
      return { rows, rowCount: rows.length };
    } }));
  }, 60_000);

  afterAll(async() => { await database.dispose() });

  const makeRecord = (id: string, conversationId: string, jobId?: string, taskIndex = 0): DecisionRecord => ({
    id, conversationId, channel: 'sulla-desktop', title: 'Pick a color?', kind: 'question', status: 'pending', attention: 'active',
    createdAt: Date.now(), expiresAt: Date.now() + 60_000,
    payload: { answerRoute: 'inbox', ...(jobId ? { askerJobId: jobId, askerTaskIndex: String(taskIndex) } : {}) },
    ...(jobId ? { requestedBy: { jobId, taskIndex } } : {}),
    questions: [{ question: 'Color?', options: [{ label: 'Blue' }, { label: 'Red' }] }],
  });

  const makeRoutedRecord = (id: string, conversationId: string, jobId: string): DecisionRecord => ({
    ...makeRecord(id, conversationId, jobId),
    route: {
      authority: 'any',
      chain: [
        { threadId: `${ conversationId }-parent`, channel: 'sulla-desktop', agentId: 'manager', jobId: `${ jobId }-parent`, taskIndex: 0, kind: 'agent' },
        { threadId: `${ conversationId }-human`, channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
      ],
      holderIndex: 0, holderSince: Date.now(), history: [],
    },
  });

  const makeHandler = () => {
    const sender = { send: vi.fn(async() => true) };
    const jobMessages = { send: vi.fn(async() => true) };
    const handler = new LateDecisionAnswerHandler(repository,
      { find: (record, options) => repository.findConversation(record, options) }, sender, jobMessages);
    return { handler, sender, jobMessages };
  };

  const makeService = (handler: LateDecisionAnswerHandler) => new DecisionService(handler, {
    pendingDecisions: repository,
    routeResolver: new DecisionRouteResolver(repository),
  });

  const answer = (record: DecisionRecord): DecisionResponse => ({
    id: record.id, conversationId: record.conversationId, action: 'answered',
    answers: [{ question: 'Color?', selected: ['Blue (after the smoke test)'] }],
  });

  async function seedJob(input: {
    jobId: string;
    threadId: string;
    agentId?: string;
    jobStatus?: string;
    taskStatus?: string;
    createdAt?: number;
  }): Promise<void> {
    await jobs.insertJob({
      jobId: input.jobId, status: 'running', createdAt: input.createdAt ?? Date.now(), finishedAt: null, taskCount: 1, results: [],
      visibility: 'hidden', parentChannel: 'sulla-desktop', parentThreadId: `${ input.threadId }-parent`,
      tasks: [{ agentId: input.agentId ?? 'asking-agent', label: 'asking task', prompt: 'test',
        status: input.taskStatus ?? 'parked', threadId: input.threadId, spawnMode: 'async' }],
    } as any);
    if (input.jobStatus && input.jobStatus !== 'running') {
      await database.query('UPDATE agent_jobs SET status=$2,finished_at=CASE WHEN $2 IN (\'completed\',\'stopped\',\'failed\') THEN NOW() ELSE finished_at END WHERE job_id=$1',
        [input.jobId, input.jobStatus]);
    }
  }

  async function seedGraphHeader(threadId: string, agentId = 'asking-agent', hidden = false): Promise<void> {
    await database.query(`INSERT INTO conversation_history (id,thread_id,agent_id,type,hidden)
      VALUES ($1,$1,$2,'graph',$3)`, [threadId, agentId, hidden]);
  }

  async function seedChatHeader(threadId: string, agentId = 'chat-owner'): Promise<void> {
    await database.query(`INSERT INTO conversation_history (id,thread_id,agent_id,type)
      VALUES ($1,$1,$2,'chat')`, [threadId, agentId]);
  }

  async function seedDecision(record: DecisionRecord): Promise<void> {
    await database.query('INSERT INTO human_decisions (id,session_id,status,record) VALUES ($1,$2,$3,$4::jsonb)',
      [record.id, `session-${ record.id }`, record.status, JSON.stringify(record)]);
  }

  async function cleanup(record: DecisionRecord, headerIds: string[], jobIds: string[] = []): Promise<void> {
    await database.query('DELETE FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ record.id }`]);
    await database.query('DELETE FROM conversation_messages WHERE id=$1 OR conversation_id=ANY($2::text[])',
      [`${ record.conversationId }:user_decision-answer:${ record.id }`, headerIds]);
    await database.query('DELETE FROM human_decisions WHERE id=$1', [record.id]);
    await database.query('DELETE FROM conversation_history WHERE id=ANY($1::text[])', [headerIds]);
    if (jobIds.length) await database.query('DELETE FROM agent_jobs WHERE job_id=ANY($1::text[])', [jobIds]);
  }

  describe('delegated task custody and answer delivery', () => {
    it('settles a parked graph task once, with one transcript, inbox row, and wake', async() => {
      // risk: user communication — a live graph answer must be durable in the graph header and wake its asker exactly once.
      const id = `graph-parked-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const jobId = `${ id }-job`;
      const record = makeRecord(id, threadId, jobId);
      const response = answer(record);
      const { handler, sender, jobMessages } = makeHandler();

      try {
        await seedJob({ jobId, threadId, taskStatus: 'parked' });
        await seedGraphHeader(threadId);
        await seedDecision(record);
        const candidate = { ...record, answeredBy: { kind: 'human' as const } };

        await expect(handler.handle(candidate, response)).resolves.toMatchObject({ settled: true, conversationId: threadId });
        await expect(handler.handle(candidate, response)).resolves.toMatchObject({ settled: true, conversationId: threadId });
        await expect(repository.findById(id)).resolves.toMatchObject({ status: 'answered', answerDelivery: 'queued', answers: response.answers });

        const transcript = await database.query<{ id: string; conversation_id: string; role: string; content: string }>(
          'SELECT id,conversation_id,role,content FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`]);
        expect(transcript).toHaveLength(1);
        expect(transcript[0]).toMatchObject({ conversation_id: threadId, role: 'user' });
        expect(transcript[0].content).toContain('Answer: Blue (after the smoke test)');
        const inbox = await database.query<{ kind: string; receiver_thread_id: string; receiver_agent_id: string; delivered_at: Date | null }>(
          'SELECT kind,receiver_thread_id,receiver_agent_id,delivered_at FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`]);
        expect(inbox).toHaveLength(1);
        expect(inbox[0]).toMatchObject({ kind: 'human', receiver_thread_id: threadId, receiver_agent_id: 'asking-agent', delivered_at: null });
        expect(sender.send).toHaveBeenCalledOnce();
        expect(jobMessages.send).not.toHaveBeenCalled();
      } finally {
        await cleanup(record, [threadId], [jobId]);
      }
    });

    it('keeps an agent-held card pending when its answer origin is unavailable, then retries with one durable delivery', async() => {
      // risk: answer loss — an unavailable transcript origin must not consume the human card before the durable answer write.
      const id = `graph-origin-retry-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const jobId = `${ id }-job`;
      const record = makeRoutedRecord(id, threadId, jobId);
      const response = answer(record);
      const { handler, sender } = makeHandler();
      const service = makeService(handler);

      try {
        await seedJob({ jobId, threadId, taskStatus: 'parked' });
        await seedDecision(record);

        await expect(service.resolve(response, { kind: 'human' })).resolves.toMatchObject({ settled: false });
        await expect(repository.findById(id)).resolves.toMatchObject({ status: 'pending', attention: 'active', route: { holderIndex: 0 } });
        await expect(database.query('SELECT id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`])).resolves.toHaveLength(0);
        await expect(database.query('SELECT message_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`])).resolves.toHaveLength(0);
        expect(sender.send).not.toHaveBeenCalled();

        await seedGraphHeader(threadId);
        await expect(service.resolve(response, { kind: 'human' })).resolves.toMatchObject({ settled: true });
        await expect(repository.findById(id)).resolves.toMatchObject({ status: 'answered', attention: 'answered', answerDelivery: 'queued',
          answeredBy: { kind: 'human' }, answers: response.answers });
        const transcript = await database.query('SELECT id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`]);
        const inbox = await database.query<{ message_id: string; receiver_agent_id: string; receiver_thread_id: string }>(
          'SELECT message_id,receiver_agent_id,receiver_thread_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`]);
        expect(transcript).toHaveLength(1);
        expect(inbox).toEqual([{ message_id: `decision-answer:${ id }`, receiver_agent_id: 'asking-agent', receiver_thread_id: threadId }]);
        expect(sender.send).toHaveBeenCalledOnce();
      } finally {
        await cleanup(record, [threadId], [jobId]);
      }
    });

    it('persists a human answer note in delegated route history', async() => {
      // risk: auditability — a human's decision context must survive the durable graph-answer handoff.
      const id = `graph-human-note-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const jobId = `${ id }-job`;
      const record = makeRoutedRecord(id, threadId, jobId);
      const response = { ...answer(record), note: 'Keep the existing deployment route.' };
      const { handler } = makeHandler();
      const service = makeService(handler);

      try {
        await seedJob({ jobId, threadId, taskStatus: 'parked' });
        await seedGraphHeader(threadId);
        await seedDecision(record);

        await expect(service.resolve(response, { kind: 'human' })).resolves.toMatchObject({ settled: true });
        await expect(repository.findById(id)).resolves.toMatchObject({
          route: { history: [expect.objectContaining({ action: 'answered', agentId: 'human', note: response.note })] },
        });
      } finally {
        await cleanup(record, [threadId], [jobId]);
      }
    });

    it('accepts an identical human retry with exactly one transcript and inbox row', async() => {
      // risk: duplicate communication — retrying Decide must return the saved answer without duplicating either durable destination.
      const id = `graph-identical-retry-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const jobId = `${ id }-job`;
      const record = makeRoutedRecord(id, threadId, jobId);
      const response = answer(record);
      const { handler, sender } = makeHandler();
      const service = makeService(handler);

      try {
        await seedJob({ jobId, threadId, taskStatus: 'parked' });
        await seedGraphHeader(threadId);
        await seedDecision(record);

        await expect(service.resolve(response, { kind: 'human' })).resolves.toMatchObject({ settled: true });
        await expect(service.resolve(response, { kind: 'human' })).resolves.toMatchObject({ settled: true });
        await expect(repository.findById(id)).resolves.toMatchObject({ status: 'answered', attention: 'answered', answerDelivery: 'queued',
          answeredBy: { kind: 'human' }, answers: response.answers });
        const transcript = await database.query('SELECT id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`]);
        const inbox = await database.query<{ message_id: string; receiver_agent_id: string; receiver_thread_id: string }>(
          'SELECT message_id,receiver_agent_id,receiver_thread_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`]);
        expect(transcript).toHaveLength(1);
        expect(inbox).toEqual([{ message_id: `decision-answer:${ id }`, receiver_agent_id: 'asking-agent', receiver_thread_id: threadId }]);
        expect(sender.send).toHaveBeenCalledOnce();
      } finally {
        await cleanup(record, [threadId], [jobId]);
      }
    });

    it('retains a stopped graph task answer without waking it', async() => {
      // risk: data loss — a stopped asker cannot receive a wake, but the human answer must still be retained.
      const id = `graph-stopped-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const jobId = `${ id }-job`;
      const record = makeRecord(id, threadId, jobId);
      const response = answer(record);
      const { handler, sender } = makeHandler();

      try {
        await seedJob({ jobId, threadId, jobStatus: 'stopped', taskStatus: 'stopped' });
        await seedGraphHeader(threadId);
        await seedDecision(record);
        await expect(handler.handle({ ...record, answeredBy: { kind: 'human' } }, response)).resolves.toMatchObject({ settled: true });

        await expect(repository.findById(id)).resolves.toMatchObject({ status: 'answered', answerDelivery: 'unavailable', answers: response.answers });
        const transcript = await database.query<{ conversation_id: string }>(
          'SELECT conversation_id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`]);
        expect(transcript).toEqual([{ conversation_id: threadId }]);
        const inbox = await database.query<{ delivered_at: Date | null; delivery: string }>(
          `SELECT delivered_at,ids->>'decisionDelivery' AS delivery FROM agent_inbox_messages WHERE message_id=$1`, [`decision-answer:${ id }`]);
        expect(inbox).toHaveLength(1);
        expect(inbox[0].delivered_at).toBeTruthy();
        expect(inbox[0].delivery).toBe('retained');
        expect(sender.send).not.toHaveBeenCalled();
      } finally {
        await cleanup(record, [threadId], [jobId]);
      }
    });

    it('keeps a parked chat-origin answer queued and wakes it once', async() => {
      // risk: regression — graph-origin routing must not alter ordinary parked chat answers.
      const id = `chat-parked-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const jobId = `${ id }-job`;
      const record = makeRecord(id, threadId, jobId);
      const { handler, sender, jobMessages } = makeHandler();

      try {
        await seedJob({ jobId, threadId, taskStatus: 'parked' });
        await seedChatHeader(threadId);
        await seedDecision(record);
        await expect(handler.handle({ ...record, answeredBy: { kind: 'human' } }, answer(record))).resolves.toMatchObject({ settled: true });

        await expect(repository.findById(id)).resolves.toMatchObject({ status: 'answered', answerDelivery: 'queued' });
        const transcript = await database.query<{ conversation_id: string }>(
          'SELECT conversation_id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`]);
        expect(transcript).toEqual([{ conversation_id: threadId }]);
        const inbox = await database.query<{ receiver_agent_id: string; delivered_at: Date | null }>(
          'SELECT receiver_agent_id,delivered_at FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`]);
        expect(inbox).toEqual([{ receiver_agent_id: 'chat-owner', delivered_at: null }]);
        expect(sender.send).toHaveBeenCalledOnce();
        expect(jobMessages.send).not.toHaveBeenCalled();
      } finally {
        await cleanup(record, [threadId], [jobId]);
      }
    });

    it('keeps a stopped chat-origin answer retained without waking it', async() => {
      // risk: regression — stopped chat answers must retain rather than restart the asker.
      const id = `chat-stopped-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const jobId = `${ id }-job`;
      const record = makeRecord(id, threadId, jobId);
      const { handler, sender } = makeHandler();

      try {
        await seedJob({ jobId, threadId, jobStatus: 'stopped', taskStatus: 'stopped' });
        await seedChatHeader(threadId);
        await seedDecision(record);
        await expect(handler.handle({ ...record, answeredBy: { kind: 'human' } }, answer(record))).resolves.toMatchObject({ settled: true });

        await expect(repository.findById(id)).resolves.toMatchObject({ status: 'answered', answerDelivery: 'unavailable' });
        const inbox = await database.query<{ delivered_at: Date | null; delivery: string }>(
          `SELECT delivered_at,ids->>'decisionDelivery' AS delivery FROM agent_inbox_messages WHERE message_id=$1`, [`decision-answer:${ id }`]);
        expect(inbox).toHaveLength(1);
        expect(inbox[0].delivered_at).toBeTruthy();
        expect(inbox[0].delivery).toBe('retained');
        expect(sender.send).not.toHaveBeenCalled();
      } finally {
        await cleanup(record, [threadId], [jobId]);
      }
    });

    it('keeps a completed graph answer retained instead of waking a finished task', async() => {
      // risk: user communication — a completed graph task cannot be reopened by an answer wake.
      const id = `graph-completed-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const jobId = `${ id }-job`;
      const record = makeRecord(id, threadId, jobId);
      const { handler, sender } = makeHandler();

      try {
        await seedJob({ jobId, threadId, jobStatus: 'completed', taskStatus: 'completed' });
        await seedGraphHeader(threadId);
        await seedDecision(record);
        await expect(handler.handle({ ...record, answeredBy: { kind: 'human' } }, answer(record))).resolves.toMatchObject({ settled: true });
        await expect(repository.findById(id)).resolves.toMatchObject({ status: 'answered', answerDelivery: 'unavailable' });
        expect(sender.send).not.toHaveBeenCalled();
      } finally {
        await cleanup(record, [threadId], [jobId]);
      }
    });

    it('answers a hidden graph header when delegated task custody is verified', async() => {
      // risk: user communication — hidden is a display flag, not an authorization boundary for a delegated asker.
      const id = `graph-hidden-custody-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const jobId = `${ id }-job`;
      const record = makeRecord(id, threadId, jobId);
      const { handler, sender } = makeHandler();

      try {
        await seedJob({ jobId, threadId, taskStatus: 'parked' });
        await seedGraphHeader(threadId, 'asking-agent', true);
        await seedDecision(record);

        await expect(handler.handle({ ...record, answeredBy: { kind: 'human' } }, answer(record))).resolves.toMatchObject({ settled: true });
        await expect(repository.findById(id)).resolves.toMatchObject({ status: 'answered', answerDelivery: 'queued' });
        const transcript = await database.query<{ conversation_id: string }>(
          'SELECT conversation_id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`]);
        expect(transcript).toEqual([{ conversation_id: threadId }]);
        expect(sender.send).toHaveBeenCalledOnce();
      } finally {
        await cleanup(record, [threadId], [jobId]);
      }
    });

    it('refuses a hidden graph header without delegated custody and writes nothing', async() => {
      // risk: authorization — hidden graph history alone must not authorize answering a card.
      const id = `graph-hidden-unproven-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const record = makeRecord(id, threadId);
      const { handler, sender } = makeHandler();

      try {
        await seedGraphHeader(threadId, 'graph-channel', true);
        await seedDecision(record);

        await expect(handler.handle({ ...record, answeredBy: { kind: 'human' } }, answer(record))).resolves.toMatchObject({
          settled: false, conversationId: threadId,
        });
        await expect(repository.findById(id)).resolves.toMatchObject({ status: 'pending' });
        const inbox = await database.query('SELECT message_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`]);
        const transcript = await database.query('SELECT id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`]);
        expect(inbox).toHaveLength(0);
        expect(transcript).toHaveLength(0);
        expect(sender.send).not.toHaveBeenCalled();
      } finally {
        await cleanup(record, [threadId]);
      }
    });

    it('uses the verified graph header agent id when it differs from task agent id', async() => {
      // risk: routing — graph channel identity and delegated task identity are distinct; receiver follows the pinned header.
      const id = `graph-channel-agent-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const jobId = `${ id }-job`;
      const record = makeRecord(id, threadId, jobId);
      const { handler } = makeHandler();

      try {
        await seedJob({ jobId, threadId, agentId: 'spawned-task-agent', taskStatus: 'parked' });
        await seedGraphHeader(threadId, 'graph-channel-agent');
        await seedDecision(record);

        await expect(handler.handle({ ...record, answeredBy: { kind: 'human' } }, answer(record))).resolves.toMatchObject({ settled: true });
        const inbox = await database.query<{ receiver_agent_id: string }>(
          'SELECT receiver_agent_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`]);
        expect(inbox).toEqual([{ receiver_agent_id: 'graph-channel-agent' }]);
      } finally {
        await cleanup(record, [threadId], [jobId]);
      }
    });

    it('routes a mixed chat/graph collision only to the chat header when graph task-thread custody does not match', async() => {
      // risk: authorization — an unverified graph header must never steal the transcript or receiver identity from the verified chat origin.
      const id = `graph-collision-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const chatHeaderId = `${ id }-chat-header`;
      const jobId = `${ id }-job`;
      const record = makeRecord(id, threadId, jobId);
      const { handler } = makeHandler();

      try {
        await seedJob({ jobId, threadId: `${ threadId }-other`, agentId: 'asking-agent', taskStatus: 'parked' });
        await database.query(`INSERT INTO conversation_history (id,thread_id,agent_id,type,last_active_at)
          VALUES ($1,$2,'not-the-asker-agent','graph',NOW()+INTERVAL '1 minute')`, [threadId, threadId]);
        await database.query(`INSERT INTO conversation_history (id,thread_id,agent_id,type,last_active_at)
          VALUES ($1,$2,'chat-owner','chat',NOW()-INTERVAL '1 minute')`, [chatHeaderId, threadId]);
        await seedDecision(record);

        await expect(handler.handle({ ...record, answeredBy: { kind: 'human' } }, answer(record))).resolves.toMatchObject({ settled: true });
        const transcript = await database.query<{ conversation_id: string }>(
          'SELECT conversation_id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`]);
        expect(transcript).toEqual([{ conversation_id: chatHeaderId }]);
        const inbox = await database.query<{ receiver_agent_id: string }>(
          'SELECT receiver_agent_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`]);
        expect(inbox).toEqual([{ receiver_agent_id: 'chat-owner' }]);
      } finally {
        await cleanup(record, [threadId, chatHeaderId], [jobId]);
      }
    });

    it('prefers the custody-verified graph header over a visible chat header for the same conversation', async() => {
      // risk: routing — the verified graph header is the asker's thread and owns the answer receiver identity.
      const id = `graph-chat-collision-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const chatHeaderId = `${ id }-chat-header`;
      const jobId = `${ id }-job`;
      const record = makeRecord(id, threadId, jobId);
      const { handler } = makeHandler();

      try {
        await seedJob({ jobId, threadId, taskStatus: 'parked' });
        await seedGraphHeader(threadId, 'graph-channel-agent', true);
        await database.query(`INSERT INTO conversation_history (id,thread_id,agent_id,type,last_active_at)
          VALUES ($1,$2,'chat-owner','chat',NOW()+INTERVAL '1 minute')`, [chatHeaderId, threadId]);
        await seedDecision(record);

        await expect(handler.handle({ ...record, answeredBy: { kind: 'human' } }, answer(record))).resolves.toMatchObject({ settled: true });
        const transcript = await database.query<{ conversation_id: string }>(
          'SELECT conversation_id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`]);
        expect(transcript).toEqual([{ conversation_id: threadId }]);
        const inbox = await database.query<{ receiver_agent_id: string }>(
          'SELECT receiver_agent_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`]);
        expect(inbox).toEqual([{ receiver_agent_id: 'graph-channel-agent' }]);
      } finally {
        await cleanup(record, [threadId, chatHeaderId], [jobId]);
      }
    });

    it('rejects an old task after thread reuse and accepts the current owner without stale writes', async() => {
      // risk: authorization and data loss — a historical task/thread link must not let an old card write into a reassigned thread.
      const id = `graph-reassigned-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const oldJobId = `${ id }-old-job`;
      const currentJobId = `${ id }-current-job`;
      const oldRecord = makeRecord(`${ id }-old`, threadId, oldJobId);
      const currentRecord = makeRecord(`${ id }-current`, threadId, currentJobId);
      const { handler, sender } = makeHandler();
      const oldCreatedAt = Date.now() - 2_000;

      try {
        await seedJob({ jobId: oldJobId, threadId, agentId: 'old-agent', taskStatus: 'parked', createdAt: oldCreatedAt });
        await seedJob({ jobId: currentJobId, threadId, agentId: 'current-agent', taskStatus: 'parked', createdAt: oldCreatedAt + 1_000 });
        await seedGraphHeader(threadId, 'current-agent');
        await seedDecision(oldRecord);
        await seedDecision(currentRecord);

        const oldResult = await handler.handle({ ...oldRecord, answeredBy: { kind: 'human' } }, answer(oldRecord));
        const oldPersisted = await repository.findById(oldRecord.id);
        const oldTranscript = await database.query('SELECT id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ oldRecord.id }`]);
        const oldInbox = await database.query('SELECT message_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ oldRecord.id }`]);
        const oldWakeCount = sender.send.mock.calls.length;

        const currentResult = await handler.handle({ ...currentRecord, answeredBy: { kind: 'human' } }, answer(currentRecord));
        const currentPersisted = await repository.findById(currentRecord.id);
        const currentTranscript = await database.query('SELECT id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ currentRecord.id }`]);
        const currentInbox = await database.query<{ receiver_agent_id: string; receiver_thread_id: string; delivered_at: Date | null }>(
          'SELECT receiver_agent_id,receiver_thread_id,delivered_at FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ currentRecord.id }`]);

      expect(oldResult).toMatchObject({ settled: false, conversationId: threadId, reason: expect.stringContaining('question was not closed') });
        expect(oldPersisted).toMatchObject({ status: 'pending' });
        expect(oldTranscript).toHaveLength(0);
        expect(oldInbox).toHaveLength(0);
        expect(oldWakeCount).toBe(0);
        expect(currentResult).toMatchObject({ settled: true, conversationId: threadId });
        expect(currentPersisted).toMatchObject({ status: 'answered', answerDelivery: 'queued' });
        expect(currentTranscript).toHaveLength(1);
        expect(currentInbox).toEqual([{ receiver_agent_id: 'current-agent', receiver_thread_id: threadId, delivered_at: null }]);
        expect(sender.send).toHaveBeenCalledOnce();
      } finally {
        await cleanup(oldRecord, [threadId]);
        await cleanup(currentRecord, [threadId], [oldJobId, currentJobId]);
      }
    });

    it('refuses a graph answer when newest task ownership is ambiguous', async() => {
      // risk: authorization — a tie between current thread owners must fail closed instead of selecting one by accident.
      const id = `graph-owner-ambiguous-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const oldJobId = `${ id }-job-a`;
      const tiedJobId = `${ id }-job-b`;
      const record = makeRecord(id, threadId, oldJobId);
      const { handler, sender } = makeHandler();
      const createdAt = Date.now() - 1_000;

      try {
        await seedJob({ jobId: oldJobId, threadId, createdAt });
        await seedJob({ jobId: tiedJobId, threadId, createdAt });
        await seedGraphHeader(threadId);
        await seedDecision(record);

        const result = await handler.handle({ ...record, answeredBy: { kind: 'human' } }, answer(record));
        const persisted = await repository.findById(id);
        const transcript = await database.query('SELECT id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`]);
        const inbox = await database.query('SELECT message_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`]);

        expect(result).toMatchObject({ settled: false, conversationId: threadId, reason: expect.stringContaining('question was not closed') });
        expect(persisted).toMatchObject({ status: 'pending' });
        expect(transcript).toHaveLength(0);
        expect(inbox).toHaveLength(0);
        expect(sender.send).not.toHaveBeenCalled();
      } finally {
        await cleanup(record, [threadId], [oldJobId, tiedJobId]);
      }
    });

    it.each([
      { name: 'missing askerJobId', payload: { answerRoute: 'inbox', askerTaskIndex: '0' }, requestedBy: undefined, taskThreadSuffix: 'thread' },
      { name: 'task thread mismatch', payload: (jobId: string) => ({ answerRoute: 'inbox', askerJobId: jobId, askerTaskIndex: '0' }), requestedBy: undefined, taskThreadSuffix: 'other-thread' },
      { name: 'requestedBy mismatch', payload: (jobId: string) => ({ answerRoute: 'inbox', askerJobId: jobId, askerTaskIndex: '0' }), requestedBy: { jobId: 'wrong-job', taskIndex: 0 }, taskThreadSuffix: 'thread' },
    ])('refuses graph custody without writing when $name', async(testCase) => {
      // risk: authorization — an unproven or contradictory asker must leave the decision and both durable destinations untouched.
      const id = `graph-unproven-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const actualJobId = `${ id }-job`;
      const claimedJobId = testCase.name === 'task thread mismatch' ? `${ id }-wrong-job` : actualJobId;
      const baseRecord = makeRecord(id, threadId, actualJobId);
      const record: DecisionRecord = {
        ...baseRecord,
        payload: typeof testCase.payload === 'function' ? testCase.payload(claimedJobId) : testCase.payload,
        requestedBy: testCase.requestedBy ?? (testCase.name === 'missing askerJobId' ? undefined : { jobId: claimedJobId, taskIndex: 0 }),
      };
      const actualTaskThreadId = testCase.taskThreadSuffix === 'other-thread' ? `${ threadId }-other` : threadId;
      const seededJobId = testCase.taskThreadSuffix === 'other-thread' ? claimedJobId : actualJobId;
      const { handler, sender } = makeHandler();

      try {
        await seedJob({ jobId: seededJobId, threadId: actualTaskThreadId, taskStatus: 'parked' });
        await seedGraphHeader(threadId);
        await seedDecision(record);
        await expect(handler.handle({ ...record, answeredBy: { kind: 'human' } }, answer(record))).resolves.toMatchObject({
          settled: false, conversationId: threadId,
        });
        await expect(repository.findById(id)).resolves.toMatchObject({ status: 'pending' });
        const inbox = await database.query('SELECT message_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`]);
        const transcript = await database.query('SELECT id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`]);
        expect(inbox).toHaveLength(0);
        expect(transcript).toHaveLength(0);
        expect(sender.send).not.toHaveBeenCalled();
      } finally {
        await cleanup(record, [threadId], [seededJobId]);
      }
    });

    it('preserves ordinary chat-origin answer delivery', async() => {
      // risk: regression — restricting graph origins must not change the established chat answer path.
      const id = `chat-answer-${ randomUUID() }`;
      const threadId = `${ id }-thread`;
      const record = makeRecord(id, threadId);
      const { handler, sender } = makeHandler();

      try {
        await database.query('INSERT INTO conversation_history (id,thread_id,agent_id,type) VALUES ($1,$1,$2,$3)',
          [threadId, 'chat-owner', 'chat']);
        await seedDecision(record);
        await expect(handler.handle({ ...record, answeredBy: { kind: 'human' } }, answer(record))).resolves.toMatchObject({ settled: true });
        await expect(repository.findById(id)).resolves.toMatchObject({ status: 'answered', answerDelivery: 'queued' });
        const transcript = await database.query<{ conversation_id: string }>(
          'SELECT conversation_id FROM conversation_messages WHERE id=$1', [`${ threadId }:user_decision-answer:${ id }`]);
        expect(transcript).toEqual([{ conversation_id: threadId }]);
        const inbox = await database.query<{ receiver_agent_id: string; delivered_at: Date | null }>(
          'SELECT receiver_agent_id,delivered_at FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`]);
        expect(inbox).toEqual([{ receiver_agent_id: 'chat-owner', delivered_at: null }]);
        expect(sender.send).toHaveBeenCalledOnce();
      } finally {
        await cleanup(record, [threadId]);
      }
    });
  });
});
