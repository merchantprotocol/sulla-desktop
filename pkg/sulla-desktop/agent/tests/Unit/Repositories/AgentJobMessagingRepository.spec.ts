// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PostgresConnection } from '@sulla/foundation/postgres';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentJobMessagingRepository } from '../../../app/Repositories/AgentJobMessagingRepository';
import { AgentJobRepository } from '../../../app/Repositories/AgentJobRepository';
import { HumanDecisionRepository } from '../../../app/Repositories/HumanDecisionRepository';
import type { DelegatedDecisionCustody } from '../../../database/models/AgentJobMessagingModel';
import { PendingDecisionRepository } from '../../../repositories/PendingDecisionRepository';
import { DecisionService } from '../../../services/DecisionService';
import { DecisionHolderNotifier, type DecisionHolderDelivery } from '../../../services/DecisionHolderNotifier';
import { LateDecisionAnswerHandler } from '../../../services/LateDecisionAnswerHandler';
import { BlockerDecisionPublisher } from '../../../services/BlockerDecisionPublisher';
import { TestDatabase } from '../../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('AgentJobMessagingRepository', () => {
  const database = new TestDatabase();
  let transactionPool: Pool;
  let jobs: AgentJobRepository;
  let messages: AgentJobMessagingRepository;

  beforeAll(async() => {
    await database.initialize();
    transactionPool = new Pool({ connectionString: database.appUrl() });
    const connection = new PostgresConnection({ query: async(sql, bindings) => {
      const rows = await database.query(sql, [...(bindings ?? [])]);
      return { rows, rowCount: rows.length };
    } });
    jobs = new AgentJobRepository(connection);
    messages = new AgentJobMessagingRepository(connection);
  }, 60_000);
  afterAll(async() => {
    await transactionPool?.end();
    await database.dispose();
  });

  class DecisionMailboxFixture {
    async open(key: string): Promise<DelegatedDecisionCustody> {
      const custody = { jobId: `decision-job-${ key }`, taskIndex: 0, threadId: `worker-${ key }`, generation: 1 };
      // Omit the persisted generation to exercise legacy generation 1, not a wildcard.
      await jobs.insertJob({ jobId: custody.jobId, status: 'running', createdAt: Date.now(),
        finishedAt: null, taskCount: 1, results: [], visibility: 'hidden',
        tasks: [{ agentId: 'worker', label: 'lane', prompt: 'work', status: 'running', threadId: custody.threadId }] });
      return custody;
    }

    async transact<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
      const tx = await transactionPool.connect();
      try {
        await tx.query('BEGIN');
        const result = await work(tx);
        await tx.query('COMMIT');
        return result;
      } catch (error) {
        await tx.query('ROLLBACK');
        throw error;
      } finally {
        tx.release();
      }
    }

    enqueue(key: string, custody: DelegatedDecisionCustody, body = 'The original answer') {
      return this.transact(tx => messages.enqueueDecisionMessage(tx, key, custody, body));
    }
  }

  const mailbox = new DecisionMailboxFixture();

  it('rolls keyed mail back with the caller transaction and keeps it out of the generic mailbox', async() => {
    // risk: an answer wakes the task even though its settlement rolled back
    const custody = await mailbox.open('rollback');
    await database.query(`INSERT INTO human_decisions (id, session_id, status, record)
      VALUES ('rollback', $1, 'pending', '{"kind":"question"}'::jsonb)`, [custody.threadId]);
    await expect(mailbox.transact(async tx => {
      await tx.query("UPDATE human_decisions SET status = 'answered' WHERE id = 'rollback'");
      const queued = await messages.enqueueDecisionMessage(tx, 'rollback', custody, 'not yet committed');
      expect(queued.state).toBe('pending');
      expect(await messages.pendingDecisionMessageIds(custody)).toEqual([]);
      throw new Error('abort settlement');
    })).rejects.toThrow('abort settlement');
    expect(await messages.decisionMessageState('decision-answer:rollback', custody)).toBe('missing');
    expect(await database.query("SELECT status FROM human_decisions WHERE id = 'rollback'")).toEqual([{ status: 'pending' }]);

    const { id } = await mailbox.transact(async tx => {
      await tx.query("UPDATE human_decisions SET status = 'answered' WHERE id = 'rollback'");
      return messages.enqueueDecisionMessage(tx, 'rollback', custody, 'committed answer');
    });
    expect(await database.query("SELECT status FROM human_decisions WHERE id = 'rollback'")).toEqual([{ status: 'answered' }]);
    expect(await messages.pendingDecisionMessageIds(custody)).toEqual([id]);
    expect(await messages.pendingMessagesForThread(custody.threadId)).toEqual([]);
    await messages.markMessagesDelivered([id], custody.threadId);
    expect(await messages.pendingDecisionMessageIds(custody)).toEqual([id]);
  });

  it('discovers persisted original custody and excludes replaced, returned and interrupted claims from replay', async() => {
    // risk: startup recovery delivers private input to a replacement or submits an unknown claim twice
    const pending = await mailbox.open('replay-pending');
    const replaced = await mailbox.open('replay-replaced');
    const returned = await mailbox.open('replay-returned');
    const interrupted = await mailbox.open('replay-interrupted');
    for (const custody of [pending, replaced, returned, interrupted]) await mailbox.enqueue(custody.jobId, custody);
    await messages.claimDecisionMessage(`decision-answer:${ interrupted.jobId }`, interrupted);
    await database.query("UPDATE agent_jobs SET tasks = jsonb_set(tasks, '{0,generation}', '2') WHERE job_id = $1", [replaced.jobId]);
    await database.query("UPDATE agent_jobs SET tasks = jsonb_set(tasks, '{0,returnedAt}', '1') WHERE job_id = $1", [returned.jobId]);
    const keys = await messages.pendingDecisionCustodies();
    expect(keys).toContainEqual(pending);
    for (const custody of [replaced, returned, interrupted]) expect(keys).not.toContainEqual(custody);
    expect(await messages.hasUnresolvedDecisionMail(interrupted)).toBe(true);
    expect(await messages.hasUnresolvedDecisionMail({ ...replaced, generation: 2 })).toBe(false);
  });

  it('does not claim on an outdated status or visibility even when custody did not change', async() => {
    // risk: the receiver changed after the runtime's final read but before the claim
    const custody = await mailbox.open('changed-route');
    const { id } = await mailbox.enqueue('changed-route', custody);
    await database.query("UPDATE agent_jobs SET tasks = jsonb_set(jsonb_set(tasks, '{0,status}', '\"parked\"'), '{0,visibility}', '\"tab\"') WHERE job_id = $1", [custody.jobId]);
    await expect(messages.claimDecisionMessage(id, custody, { taskStatus: 'running', visibility: 'tab' })).resolves.toBeNull();
    await expect(messages.claimDecisionMessage(id, custody, { taskStatus: 'parked', visibility: 'hidden' })).resolves.toBeNull();
    await expect(messages.claimDecisionMessage(id, custody, { taskStatus: 'parked', visibility: 'tab' })).resolves.toMatchObject({ id, custody });
  });

  it('fences exact claims by current status, promotion and token at provider admission', async() => {
    // risk: disclosure after promotion or a different runtime reclaims the answer
    const custody = await mailbox.open('provider-admission');
    const { id } = await mailbox.enqueue('provider-admission', custody);
    const hidden = { taskStatus: 'running', visibility: 'hidden' } as const;
    const tab = { taskStatus: 'running', visibility: 'tab' } as const;
    const first = (await messages.claimDecisionMessage(id, custody, hidden))!;
    expect(await messages.canAdmitDecisionClaim(first, hidden)).toBe(true);
    await database.query(`UPDATE agent_jobs SET tasks = jsonb_set(tasks, '{0,promotedToTab}', 'true') WHERE job_id = $1`, [custody.jobId]);
    expect(await messages.canAdmitDecisionClaim(first, hidden)).toBe(false);
    expect(await messages.releaseUnsubmittedDecisionMessage(first)).toBe(true);
    expect(await messages.claimDecisionMessage(id, custody, hidden)).toBeNull();
    const second = (await messages.claimDecisionMessage(id, custody, tab))!;
    expect(await messages.canAdmitDecisionClaim(first, tab)).toBe(false);
    expect(await messages.releaseUnsubmittedDecisionMessage(first)).toBe(false);
    expect(await messages.canAdmitDecisionClaim(second, tab)).toBe(true);
    await database.query(`UPDATE agent_jobs SET tasks = jsonb_set(tasks, '{0,status}', '"parked"') WHERE job_id = $1`, [custody.jobId]);
    expect(await messages.canAdmitDecisionClaim(second, tab)).toBe(false);
  });

  it('allows only the admitted token to settle after the same generation returns and becomes terminal', async() => {
    // risk: successful tool-loop delivery never records a receipt, or terminal intake accidentally reopens
    const custody = await mailbox.open('terminal-receipt');
    const { id } = await mailbox.enqueue('terminal-receipt', custody);
    const pending = await mailbox.enqueue('terminal-pending', custody);
    const unsubmitted = await mailbox.enqueue('terminal-unsubmitted', custody);
    const route = { taskStatus: 'running', visibility: 'hidden' } as const;
    const claim = (await messages.claimDecisionMessage(id, custody, route))!;
    expect(await messages.canAdmitDecisionClaim(claim, route)).toBe(true);
    const neverAdmitted = (await messages.claimDecisionMessage(unsubmitted.id, custody, route))!;
    await database.query(`UPDATE agent_jobs SET status = 'completed',
      tasks = jsonb_set(jsonb_set(tasks, '{0,status}', '"completed"'), '{0,returnedAt}', '42')
      WHERE job_id = $1`, [custody.jobId]);
    expect(await messages.canAdmitDecisionClaim(claim, route)).toBe(false);
    expect(await messages.claimDecisionMessage(pending.id, custody)).toBeNull();
    expect(await messages.consumeDecisionMessage(neverAdmitted)).toBe(false);
    expect(await messages.consumeDecisionMessage({ ...claim, claimId: '00000000-0000-4000-a000-000000000000' })).toBe(false);
    expect(await messages.consumeDecisionMessage({ ...claim, custody: { ...custody, generation: 2 } })).toBe(false);
    expect(await messages.consumeDecisionMessage(claim)).toBe(true);
    expect(await messages.decisionMessageState(id, custody)).toBe('consumed');
    expect(await messages.pendingDecisionMessageIds(custody)).toEqual([]);
  });

  it('reports a consumed receipt only to exact non-null custody', async() => {
    // risk: malformed or unrelated custody falsely acknowledges delivery
    const custody = await mailbox.open('consumed-custody');
    const { id } = await mailbox.enqueue('consumed-custody', custody);
    const claim = await messages.claimDecisionMessage(id, custody);
    expect(await messages.consumeDecisionMessage(claim!)).toBe(true);

    const mismatches = [
      { jobId: null },
      { taskIndex: null },
      { threadId: null },
      { generation: null },
      { jobId: 'different-job' },
      { taskIndex: 1 },
      { threadId: 'different-thread' },
      { generation: 2 },
    ];
    for (const mismatch of mismatches) {
      // Simulate a nullable runtime payload crossing the typed repository boundary.
      const invalid = { ...custody, ...mismatch } as DelegatedDecisionCustody;
      expect(await messages.decisionMessageState(id, invalid)).toBe('unavailable');
    }
    expect(await messages.decisionMessageState(id, custody)).toBe('consumed');
  });

  it('deduplicates concurrent enqueues and claims and never overwrites or reopens consumed mail', async() => {
    // risk: duplicate side effects when settlement or intake races
    const custody = await mailbox.open('dedupe');
    const alternate = await mailbox.open('alternate');
    const initial = await Promise.all([mailbox.enqueue('dedupe', custody), mailbox.enqueue('dedupe', custody)]);
    const { id } = initial[0];
    expect(initial).toEqual([{ id, state: 'pending' }, { id, state: 'pending' }]);
    expect((await mailbox.enqueue('dedupe', alternate)).state).toBe('unavailable');
    expect(await messages.pendingDecisionMessageIds(alternate)).toEqual([]);
    await mailbox.enqueue('dedupe', custody, 'reformatted retry');
    const claims = await Promise.all([messages.claimDecisionMessage(id, custody), messages.claimDecisionMessage(id, custody)]);
    const claim = claims.find(value => value !== null);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claim?.message).toBe('The original answer');
    expect(await messages.decisionMessageState(id, custody)).toBe('claimed');
    expect(await messages.consumeDecisionMessage(claim!)).toBe(true);
    expect(await mailbox.enqueue('dedupe', custody, 'another retry')).toEqual({ id, state: 'consumed' });
    expect(await messages.pendingDecisionMessageIds(custody)).toEqual([]);
    expect(await messages.claimDecisionMessage(id, custody)).toBeNull();
  });

  it('rejects generation replacement and never receipts unadmitted mail after return', async() => {
    // risk: a successor inherits the original task's answer, or a late receipt settles its mail
    const original = await mailbox.open('replaced');
    const { id } = await mailbox.enqueue('replaced', original);
    const claim = await messages.claimDecisionMessage(id, original);
    expect(claim).not.toBeNull();
    await database.query(`UPDATE agent_jobs SET tasks = jsonb_set(tasks, '{0,generation}', '2')
      WHERE job_id = $1`, [original.jobId]);

    const replacement = { ...original, generation: 2 };
    expect(await messages.decisionMessageState(id, original)).toBe('unavailable');
    expect(await messages.claimDecisionMessage(id, original)).toBeNull();
    expect(await messages.claimDecisionMessage(id, replacement)).toBeNull();
    expect(await messages.consumeDecisionMessage(claim!)).toBe(false);
    expect(await messages.releaseUnsubmittedDecisionMessage(claim!)).toBe(false);
    expect((await mailbox.enqueue('replaced', replacement)).state).toBe('unavailable');
    expect((await mailbox.enqueue('new-on-old-generation', original)).state).toBe('unavailable');

    const queued = await mailbox.enqueue('new-generation', replacement);
    expect(queued.state).toBe('pending');
    const replacementClaim = await messages.claimDecisionMessage(queued.id, replacement);
    expect(replacementClaim).not.toBeNull();
    await database.query(`UPDATE agent_jobs SET tasks = jsonb_set(tasks, '{0,returnedAt}', '42')
      WHERE job_id = $1`, [original.jobId]);
    expect(await messages.consumeDecisionMessage(replacementClaim!)).toBe(false);
    expect((await mailbox.enqueue('after-return', replacement)).state).toBe('unavailable');
  });

  it('rejects a late receipt after a proven pre-submit release and reclaim', async() => {
    // risk: an old attempt acknowledges the new intake before it consumes the answer
    const custody = await mailbox.open('stale-claim');
    const { id } = await mailbox.enqueue('stale-claim', custody);
    const first = await messages.claimDecisionMessage(id, custody);
    expect(await messages.releaseUnsubmittedDecisionMessage(first!)).toBe(true);
    const second = await messages.claimDecisionMessage(id, custody);
    expect(second?.claimId).not.toBe(first?.claimId);
    expect(await messages.consumeDecisionMessage(first!)).toBe(false);
    expect(await messages.releaseUnsubmittedDecisionMessage(first!)).toBe(false);
    expect(await messages.consumeDecisionMessage(second!)).toBe(true);
  });

  it('round-trips messages and makes delivery acknowledgement idempotent', async() => {
    // risk: duplicate delivery of parent-to-worker instructions
    await jobs.insertJob({ jobId: 'message-idempotency', status: 'running', createdAt: Date.now(),
      finishedAt: null, taskCount: 1, results: [], visibility: 'hidden',
      tasks: [{ agentId: 'worker', label: 'lane', prompt: 'work', status: 'running', threadId: 'message-thread' }] });
    const target = (await messages.targetsForJob('message-idempotency'))[0];
    const queued = await messages.queueMessage(target, 'continue', 'decision');
    expect(queued.messageKind).toBe('decision');
    expect(await messages.pendingMessagesForThread('message-thread')).toMatchObject([{ message: 'continue', messageKind: 'decision' }]);
    await messages.markMessagesDelivered([queued.id], 'message-thread');
    await database.query("UPDATE agent_job_messages SET delivered_at = TIMESTAMP '2000-01-01 00:00:00' WHERE id = $1", [queued.id]);
    const [{ delivered_at: firstDelivery }] = await database.query<{ delivered_at: Date }>('SELECT delivered_at FROM agent_job_messages WHERE id = $1', [queued.id]);
    await messages.markMessagesDelivered([queued.id], 'message-thread');
    expect(await messages.pendingMessagesForThread('message-thread')).toEqual([]);
    const [{ delivered_at: secondDelivery }] = await database.query<{ delivered_at: Date }>('SELECT delivered_at FROM agent_job_messages WHERE id = $1', [queued.id]);
    expect(secondDelivery.getTime()).toBe(firstDelivery.getTime());
  });

  it('retries a failed blocker insert on unchanged reports without duplicating answered decisions', async() => {
    // risk: orchestration liveness — a persisted check-in whose decision insert failed must retry into one answerable parent decision, while unchanged or already-answered reports must not duplicate it.
    const suffix = `blocker-${ Date.now() }`;
    const managerThread = `${ suffix }-manager`;
    const childThread = `${ suffix }-child`;
    const managerJob = `${ suffix }-manager-job`;
    const childJob = `${ suffix }-child-job`;
    await jobs.insertJob({ jobId: managerJob, status: 'running', createdAt: Date.now(), finishedAt: null, taskCount: 1,
      results: [], visibility: 'hidden', parentChannel: 'root-channel', parentThreadId: `${ suffix }-root`,
      tasks: [{ agentId: 'manager', label: 'manager', prompt: 'manage work', status: 'running', threadId: managerThread }] });
    await jobs.insertJob({ jobId: childJob, status: 'running', createdAt: Date.now(), finishedAt: null, taskCount: 1,
      results: [], visibility: 'hidden', parentChannel: 'manager-channel', parentThreadId: managerThread,
      tasks: [{ agentId: 'worker', label: 'database lane', prompt: 'work', status: 'running', threadId: childThread }] });

    const queryClient = { query: async(sql: string, params?: unknown[]) => database.query(sql, params) };
    const pending = new PendingDecisionRepository(queryClient as any);
    const decisionRecords = new HumanDecisionRepository(queryClient as any);
    const holderDeliveries: Array<{ jobId?: string; taskIndex?: number; message: string }> = [];
    const parkQuestionAsker = vi.fn(async() => false);
    const holderDelivery: DecisionHolderDelivery = {
      sendJob: async(input) => {
        holderDeliveries.push({ jobId: input.jobId, taskIndex: input.taskIndex, message: input.message });
        return { successBoolean: true, responseString: JSON.stringify({ queuedForNextBoundary: 1 }) };
      },
      enqueueChat: (_channel, _thread, entry) => { holderDeliveries.push({ message: entry.notice }); return true; },
      canUseTool: async() => true,
      humanIsActive: async() => false,
      canSteer: async() => true,
    };
    const holder = new DecisionHolderNotifier(holderDelivery);
    const answerer = new LateDecisionAnswerHandler(pending as any, { send: async() => true }, {
      send: async(jobId, taskIndex, message) => {
        const target = (await messages.targetsForJob(jobId, taskIndex))[0];
        if (!target) return false;
        await messages.queueMessage(target, message, 'decision');
        return true;
      },
    });
    const decisions = new DecisionService(answerer, {
      pendingDecisions: pending as any,
      decisions: decisionRecords as any,
      holderNotifier: holder as any,
      askerWaiter: { park: async() => undefined, parkQuestionAsker } as any,
    });
    const publisher = new BlockerDecisionPublisher(decisions);
    const blocker = 'Which schema should this migration use?';
    const childChannel = 'worker-channel';
    const report = (blockers: string[]) => messages.appendCheckin(childThread, { step: blockers.length ? 'blocked' : 'unblocked', summary: 'Worker progress', blockers });

    const first = await report([blocker]);
    expect(first?.blockersChanged).toBe(true);
    vi.spyOn(pending, 'latestBlockerForTask').mockRejectedValueOnce(new Error('transient lookup failure'));
    await expect(publisher.publish(first!, childThread, childChannel)).rejects.toThrow('transient lookup failure');
    expect(await pending.latestBlockerForTask(childJob, 0)).toBeUndefined();

    const retry = await report([blocker]);
    expect(retry?.blockersChanged).toBe(false);
    await publisher.publish(retry!, childThread, childChannel);
    const created = await pending.latestBlockerForTask(childJob, 0);
    expect(created).toMatchObject({ kind: 'question', status: 'pending', requestedBy: { jobId: childJob, taskIndex: 0, label: 'database lane' } });
    expect(created?.channel).toBe(childChannel);
    expect(created?.route?.chain[0]).toMatchObject({ threadId: managerThread, jobId: managerJob, taskIndex: 0, kind: 'agent' });
    expect(created?.route?.chain[0]?.channel).toBe('manager-channel');
    expect(holderDeliveries).toHaveLength(1);
    expect(holderDeliveries[0]).toMatchObject({ jobId: managerJob, taskIndex: 0 });
    expect(holderDeliveries[0].message).toContain(`[Decision from database lane (decision ${ created?.id })]`);
    expect(holderDeliveries[0].message).toContain(`${ childJob } task 0`);
    expect(holderDeliveries[0].message).toContain(blocker);
    expect(parkQuestionAsker).not.toHaveBeenCalled();
    expect(await decisions.openBlockerTaskKeys([childJob])).toEqual(new Set([`${ childJob }#0`]));
    const [{ count: blockerDecisionCount }] = await database.query<{ count: string }>(`SELECT count(*)::text AS count FROM human_decisions
      WHERE record->>'kind'='question' AND record#>>'{payload,blockerJobId}'=$1 AND record#>>'{payload,blockerTaskIndex}'=$2`, [childJob, '0']);
    expect(blockerDecisionCount).toBe('1');

    const repeated = await report([blocker]);
    expect(repeated?.blockersChanged).toBe(false);
    await publisher.publish(repeated!, childThread, childChannel);
    expect(holderDeliveries).toHaveLength(1);
    expect((await pending.latestBlockerForTask(childJob, 0))?.id).toBe(created?.id);

    const changed = await report(['Use the compatible migration schema instead.']);
    await publisher.publish(changed!, childThread, childChannel);
    const changedDecision = await pending.latestBlockerForTask(childJob, 0);
    expect(changedDecision?.id).not.toBe(created?.id);
    expect((await pending.findById(created!.id))?.attention).toBe('dismissed');
    expect(holderDeliveries).toHaveLength(2);

    const cleared = await report([]);
    expect(cleared?.blockersChanged).toBe(true);
    await publisher.publish(cleared!, childThread, childChannel);
    expect((await pending.latestBlockerForTask(childJob, 0))?.attention).toBe('dismissed');
    expect(await decisions.openBlockerTaskKeys([childJob])).toEqual(new Set());

    const reraised = await report([blocker]);
    await publisher.publish(reraised!, childThread, childChannel);
    const replacement = await pending.latestBlockerForTask(childJob, 0);
    expect(replacement?.id).not.toBe(changedDecision?.id);
    expect(holderDeliveries).toHaveLength(3);

    const answers = [{ question: replacement!.questions![0].question, selected: ['Acknowledged; continue'] }];
    await expect(decisions.answerAsAgent(managerThread, replacement!.id, 'answer', answers))
      .resolves.toMatchObject({ settled: true });
    expect(await pending.findById(replacement!.id)).toMatchObject({
      status: 'answered',
      answeredBy: { kind: 'agent', threadId: managerThread, agentId: 'manager' },
      answers,
      answerDelivery: 'delivered',
    });
    const mailboxEntries = await messages.pendingMessagesForThread(childThread);
    expect(mailboxEntries).toHaveLength(1);
    expect(mailboxEntries[0]).toMatchObject({
      jobId: childJob,
      taskIndex: 0,
      messageKind: 'decision',
      message: expect.stringContaining(answers[0].selected[0]),
    });
    expect(await decisions.openBlockerTaskKeys([childJob])).toEqual(new Set());

    await expect(decisions.answerAsAgent(managerThread, replacement!.id, 'answer', answers))
      .resolves.toMatchObject({ settled: false });
    const answeredRetry = await report([blocker]);
    expect(answeredRetry?.blockersChanged).toBe(false);
    await publisher.publish(answeredRetry!, childThread, childChannel);
    expect((await pending.latestBlockerForTask(childJob, 0))?.id).toBe(replacement?.id);
    expect(await messages.pendingMessagesForThread(childThread)).toEqual(mailboxEntries);
    expect(holderDeliveries).toHaveLength(3);

    const finishing = await report(['A new blocker before the child returns']);
    await publisher.publish(finishing!, childThread, childChannel);
    await database.query(`UPDATE agent_jobs SET tasks=jsonb_set(tasks, '{0,status}', '"completed"') WHERE job_id=$1`, [childJob]);
    expect((await pending.latestBlockerForTask(childJob, 0))?.status).toBe('pending');
    expect(await decisions.openBlockerTaskKeys([childJob])).toEqual(new Set([`${ childJob }#0`]));
  });

  it('keeps blocker decisions task-scoped when three children publish concurrently', async() => {
    // risk: tenant/task isolation — simultaneous child blockers must not overwrite or merge decisions.
    const suffix = `parallel-blocker-${ Date.now() }`;
    const managerThread = `${ suffix }-manager`;
    const managerJob = `${ suffix }-manager-job`;
    await jobs.insertJob({ jobId: managerJob, status: 'running', createdAt: Date.now(), finishedAt: null, taskCount: 1,
      results: [], visibility: 'hidden', parentChannel: 'sulla-desktop', parentThreadId: `${ suffix }-root`,
      tasks: [{ agentId: 'manager', label: 'manager', prompt: 'manage work', status: 'running', threadId: managerThread }] });
    const queryClient = { query: async(sql: string, params?: unknown[]) => database.query(sql, params) };
    const pending = new PendingDecisionRepository(queryClient as any);
    const holder = new DecisionHolderNotifier({
      sendJob: async() => ({ successBoolean: true, responseString: '{"queuedForNextBoundary":1}' }),
      enqueueChat: async() => true,
      canUseTool: async() => true,
      humanIsActive: async() => false,
      canSteer: async() => true,
    } as any);
    const decisions = new DecisionService(undefined, { pendingDecisions: pending as any, decisions: new HumanDecisionRepository(queryClient as any) as any,
      holderNotifier: holder as any, askerWaiter: { park: async() => undefined, parkQuestionAsker: async() => false } as any });
    const publisher = new BlockerDecisionPublisher(decisions);
    const childJobs = [0, 1, 2].map(index => `${ suffix }-child-job-${ index }`);
    const childThreads = childJobs.map((_job, index) => `${ suffix }-child-${ index }`);
    for (let index = 0; index < childJobs.length; index++) await jobs.insertJob({ jobId: childJobs[index], status: 'running', createdAt: Date.now(), finishedAt: null,
      taskCount: 1, results: [], visibility: 'hidden', parentChannel: 'sulla-desktop', parentThreadId: managerThread,
      tasks: [{ agentId: 'worker', label: `worker ${ index }`, prompt: 'work', status: 'running', threadId: childThreads[index] }] });

    const receipts = await Promise.all(childThreads.map((thread, index) => messages.appendCheckin(thread, {
      step: 'blocked', summary: 'Need a manager decision', blockers: [`choice ${ index }`],
    })));
    await Promise.all(receipts.map((receipt, index) => publisher.publish(receipt!, childThreads[index], 'sulla-desktop')));
    const records = await Promise.all(childJobs.map(jobId => pending.latestBlockerForTask(jobId, 0)));
    expect(records).toHaveLength(3);
    expect(new Set(records.map(record => record?.id)).size).toBe(3);
    expect(await decisions.openBlockerTaskKeys(childJobs)).toEqual(new Set(childJobs.map(jobId => `${ jobId }#0`)));
  });

  it('keeps the decision open and routes around a terminal parent without waking its dead task', async() => {
    // risk: liveness — a parent that has finished must not receive a stale job wake or destroy the child's pending decision.
    const suffix = `terminal-parent-blocker-${ Date.now() }`;
    const grandparentThread = `${ suffix }-grandparent`;
    const managerThread = `${ suffix }-manager`;
    const childThread = `${ suffix }-child`;
    const grandparentJob = `${ suffix }-grandparent-job`;
    const managerJob = `${ suffix }-manager-job`;
    const childJob = `${ suffix }-child-job`;
    await jobs.insertJob({ jobId: grandparentJob, status: 'running', createdAt: Date.now(), finishedAt: null, taskCount: 1,
      results: [], visibility: 'hidden', parentChannel: 'sulla-desktop', parentThreadId: `${ suffix }-root`,
      tasks: [{ agentId: 'lead', label: 'lead', prompt: 'lead', status: 'running', threadId: grandparentThread }] });
    await jobs.insertJob({ jobId: managerJob, status: 'running', createdAt: Date.now(), finishedAt: null, taskCount: 1,
      results: [], visibility: 'hidden', parentChannel: 'sulla-desktop', parentThreadId: grandparentThread,
      tasks: [{ agentId: 'manager', label: 'manager', prompt: 'manage', status: 'running', threadId: managerThread }] });
    await jobs.insertJob({ jobId: childJob, status: 'running', createdAt: Date.now(), finishedAt: null, taskCount: 1,
      results: [], visibility: 'hidden', parentChannel: 'sulla-desktop', parentThreadId: managerThread,
      tasks: [{ agentId: 'worker', label: 'worker', prompt: 'work', status: 'running', threadId: childThread }] });
    await database.query("UPDATE agent_jobs SET status='completed' WHERE job_id=$1", [managerJob]);

    const queryClient = { query: async(sql: string, params?: unknown[]) => database.query(sql, params) };
    const pending = new PendingDecisionRepository(queryClient as any);
    const delivered: Array<{ jobId: string; taskIndex: number; message: string }> = [];
    const holderDelivery: DecisionHolderDelivery = {
      sendJob: async(input) => { delivered.push(input); return { successBoolean: true, responseString: '{"queuedForNextBoundary":1}' }; },
      enqueueChat: () => true,
      canUseTool: async() => true,
      humanIsActive: async() => false,
      canSteer: async() => true,
    };
    const holder = new DecisionHolderNotifier(holderDelivery);
    const decisions = new DecisionService(undefined, { pendingDecisions: pending as any,
      decisions: new HumanDecisionRepository(queryClient as any) as any, holderNotifier: holder as any,
      askerWaiter: { park: async() => undefined, parkQuestionAsker: async() => false } as any });
    const publisher = new BlockerDecisionPublisher(decisions);
    const receipt = await messages.appendCheckin(childThread, { step: 'blocked', summary: 'Manager is gone', blockers: ['Need a decision'] });
    await publisher.publish(receipt!, childThread, 'sulla-desktop');
    const record = await pending.latestBlockerForTask(childJob, 0);
    expect(record?.status).toBe('pending');
    expect(record?.route?.chain[record.route.holderIndex]).toMatchObject({ threadId: grandparentThread, jobId: grandparentJob, kind: 'agent' });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ jobId: grandparentJob, taskIndex: 0 });
    expect(delivered[0].jobId).not.toBe(managerJob);

    await database.query(`UPDATE agent_jobs SET tasks=jsonb_set(tasks, '{0,status}', '"completed"') WHERE job_id=$1`, [childJob]);
    expect((await pending.latestBlockerForTask(childJob, 0))?.status).toBe('pending');
    expect(await decisions.openBlockerTaskKeys([childJob])).toEqual(new Set([`${ childJob }#0`]));
  });

  it('routes a non-zero task blocker to the exact parent task with numeric task indexes', async() => {
    // risk: liveness — a bigint task index read back as a string fails strict task matching, so the parent never receives the decision.
    const suffix = `nonzero-task-blocker-${ Date.now() }`;
    const managerThread = `${ suffix }-manager`;
    const childThread = `${ suffix }-child-2`;
    const managerJob = `${ suffix }-manager-job`;
    const childJob = `${ suffix }-child-job`;
    await jobs.insertJob({ jobId: managerJob, status: 'running', createdAt: Date.now(), finishedAt: null, taskCount: 2,
      results: [], visibility: 'hidden', parentChannel: 'sulla-desktop', parentThreadId: `${ suffix }-root`,
      tasks: [
        { agentId: 'manager', label: 'other manager', prompt: 'other', status: 'running', threadId: `${ suffix }-manager-0` },
        { agentId: 'manager', label: 'manager', prompt: 'manage', status: 'running', threadId: managerThread },
      ] });
    await jobs.insertJob({ jobId: childJob, status: 'running', createdAt: Date.now(), finishedAt: null, taskCount: 3,
      results: [], visibility: 'hidden', parentChannel: 'sulla-desktop', parentThreadId: managerThread,
      tasks: [0, 1, 2].map(index => ({ agentId: 'worker', label: `lane ${ index }`, prompt: 'work', status: 'running', threadId: `${ suffix }-child-${ index }` })) });

    const queryClient = { query: async(sql: string, params?: unknown[]) => database.query(sql, params) };
    const pending = new PendingDecisionRepository(queryClient as any);
    expect(await pending.taskForThread(childThread)).toMatchObject({ jobId: childJob, taskIndex: 2 });
    const holder = new DecisionHolderNotifier({
      sendJob: async(input) => {
        const target = (await messages.targetsForJob(input.jobId, input.taskIndex))[0];
        if (!target) return { successBoolean: false, responseString: 'no live task' };
        await messages.queueMessage(target, input.message, 'decision');
        return { successBoolean: true, responseString: '{"queuedForNextBoundary":1}' };
      },
      enqueueChat: async() => true,
      canUseTool: async() => true,
      humanIsActive: async() => false,
      canSteer: async() => true,
    } as any);
    const decisions = new DecisionService(undefined, { pendingDecisions: pending as any,
      decisions: new HumanDecisionRepository(queryClient as any) as any, holderNotifier: holder as any,
      askerWaiter: { park: async() => undefined, parkQuestionAsker: async() => false } as any });
    const receipt = await messages.appendCheckin(childThread, { step: 'blocked', summary: 'Need a manager decision', blockers: ['Pick a lane'] });
    await new BlockerDecisionPublisher(decisions).publish(receipt!, childThread, 'sulla-desktop');

    const record = await pending.latestBlockerForTask(childJob, 2);
    expect(record?.requestedBy?.taskIndex).toBe(2);
    expect(record?.route?.chain[0]).toMatchObject({ threadId: managerThread, jobId: managerJob, kind: 'agent' });
    expect(record?.route?.chain[0]?.taskIndex).toBe(1);
    const delivered = await messages.pendingMessagesForThread(managerThread);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ jobId: managerJob, taskIndex: 1, messageKind: 'decision' });
    expect(await messages.pendingMessagesForThread(`${ suffix }-manager-0`)).toEqual([]);
  });
});
