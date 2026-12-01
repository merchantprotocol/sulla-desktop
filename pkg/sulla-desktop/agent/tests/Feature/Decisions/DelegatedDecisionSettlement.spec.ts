// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import type { DecisionAskerCustody, DecisionRecord } from '@pkg/shared/decisions';
import { PostgresConnection } from '@sulla/foundation/postgres';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentJobMessagingRepository } from '../../../app/Repositories/AgentJobMessagingRepository';
import { AgentJobRepository } from '../../../app/Repositories/AgentJobRepository';
import { DelegatedDecisionSettlement, type DelegatedDecisionAnswer, type DelegatedDecisionAnswerCAS } from '../../../services/DelegatedDecisionSettlement';
import { TestDatabase } from '../../Support/TestDatabase';

type Query = Pick<PoolClient, 'query'>;
const dbDescribe = TestDatabase.available() || process.env.CI ? describe : describe.skip;

/** This SQL fixture only models the injected CAS seam; production authority belongs to its caller. */
class DecisionCASFixture implements DelegatedDecisionAnswerCAS {
  async recordQueued(tx: Query, { record, answers }: DelegatedDecisionAnswer, custody: DecisionAskerCustody) {
    const params = [record.id, record.conversationId, JSON.stringify(custody), JSON.stringify(answers)];
    const changed = await tx.query(`
      UPDATE human_decisions SET status='answered',
        record=record || jsonb_build_object('status','answered','answerDelivery','queued','answers',$4::jsonb)
      WHERE id=$1 AND record->>'conversationId'=$2 AND record->'askerCustody'=$3::jsonb
        AND record->>'kind'='question' AND status='pending' RETURNING id`, params);
    if (changed.rowCount === 1) return { outcome: 'applied' } as const;
    const { rows: [existing] } = await tx.query<{ delivery: 'queued' | 'unavailable' }>(`
      SELECT record->>'answerDelivery' AS delivery FROM human_decisions
      WHERE id=$1 AND record->>'conversationId'=$2 AND record->'askerCustody'=$3::jsonb
        AND record->'answers'=$4::jsonb AND status='answered'
        AND record->>'answerDelivery' IN ('queued','unavailable')`, params);
    return existing ? { outcome: 'duplicate', delivery: existing.delivery } as const : { outcome: 'conflict' } as const;
  }

  async markUnavailable(tx: Query, id: string, custody: DecisionAskerCustody): Promise<boolean> {
    const updated = await tx.query(`UPDATE human_decisions SET record=jsonb_set(record,'{answerDelivery}','"unavailable"')
      WHERE id=$1 AND record->'askerCustody'=$2::jsonb AND status='answered' AND record->>'answerDelivery'='queued'`,
    [id, JSON.stringify(custody)]);
    return updated.rowCount === 1;
  }
}

class SettlementFixture {
  readonly database = new TestDatabase();
  private pool?: Pool;
  private readonly connection = new PostgresConnection({ query: async(sql, bindings) => {
    const rows = await this.database.query(sql, [...(bindings ?? [])]);
    return { rows, rowCount: rows.length };
  } });

  readonly mailbox = new AgentJobMessagingRepository(this.connection);
  private readonly jobs = new AgentJobRepository(this.connection);
  private readonly decisions = new DecisionCASFixture();

  async initialize(): Promise<void> {
    await this.database.initialize();
    this.pool = new Pool({ connectionString: this.database.appUrl() });
  }

  async dispose(): Promise<void> {
    await this.pool?.end();
    await this.database.dispose();
  }

  async transaction<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
    const tx = await this.pool!.connect();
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

  settlement(wake: ConstructorParameters<typeof DelegatedDecisionSettlement>[3]) {
    return new DelegatedDecisionSettlement(this, this.decisions, this.mailbox, wake);
  }

  async seed(liveGeneration = 2) {
    const id = randomUUID();
    const custody = { jobId: `job-${ id }`, taskIndex: 0, threadId: `thread-${ id }`, generation: 2 };
    const record: DecisionRecord = {
      id, conversationId: custody.threadId, channel: 'worker', title: 'Which schema?',
      kind: 'question', status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 60_000, askerCustody: custody,
    };
    await this.jobs.insertJob({
      jobId: custody.jobId, status: 'running', createdAt: Date.now(), finishedAt: null, taskCount: 1, results: [],
      visibility: 'hidden', tasks: [{ agentId: 'worker', label: 'worker', prompt: 'work', status: 'parked',
        threadId: custody.threadId, generation: liveGeneration }],
    });
    await this.database.query("INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, 'pending', $3::jsonb)",
      [id, custody.threadId, JSON.stringify(record)]);
    const input: DelegatedDecisionAnswer = { record, answers: [{ question: record.title, selected: ['compatible'] }], body: 'Use the compatible schema' };
    return { input, custody, mailId: `decision-answer:${ id }` };
  }

  decision(id: string) {
    return this.database.query(`SELECT status, record->>'answerDelivery' AS delivery, record->'answers' AS answers
      FROM human_decisions WHERE id=$1`, [id]);
  }

  mail(id: string) {
    return this.database.query(`SELECT id, job_id, task_index, thread_id, generation, message
      FROM agent_job_decision_mail WHERE id=$1`, [id]);
  }
}

dbDescribe('DelegatedDecisionSettlement against PostgreSQL', () => {
  const fixture = new SettlementFixture();
  beforeAll(() => fixture.initialize(), 60_000);
  afterAll(() => fixture.dispose());

  it('rolls back the answer when PostgreSQL rejects the mail insert and permits a retry', async() => {
    // risk: a terminal answer without its durable mail can never reach the asker
    const { input, custody, mailId } = await fixture.seed();
    const wake = vi.fn(async() => 'deferred' as const);
    const settlement = fixture.settlement({ wake });
    // PostgreSQL text rejects NUL; the answer JSON itself is valid and is written before the mail INSERT.
    await expect(settlement.settle({ ...input, body: 'invalid\0mail' })).rejects.toMatchObject({ code: '22021' });
    expect(await fixture.decision(input.record.id)).toEqual([{ status: 'pending', delivery: null, answers: null }]);
    expect(await fixture.mail(mailId)).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
    await expect(settlement.settle(input)).resolves.toEqual({ outcome: 'queued', mailId });
    expect(await fixture.mailbox.pendingDecisionMessageIds(custody)).toEqual([mailId]);
    expect(wake).toHaveBeenCalledExactlyOnceWith(mailId, custody);
  });

  it('settles once under a race and wakes only when both committed writes are visible', async() => {
    // risk: duplicate wake, overwritten first mail, or wake before the receiver can read its answer
    const { input, custody, mailId } = await fixture.seed();
    const wake = vi.fn(async(id: string) => {
      const observation = { decision: await fixture.decision(input.record.id), mail: await fixture.mail(id) };
      return observation;
    });
    const settlement = fixture.settlement({ wake: async(id, original) => {
      expect(original).toEqual(custody);
      await wake(id);
      throw new Error('transport unavailable');
    } });
    const reformatted = { ...input, body: 'Same answer, different formatting' };
    const attempts = [input, reformatted];
    const results = await Promise.all(attempts.map(attempt => settlement.settle(attempt)));
    expect(results).toContainEqual({ outcome: 'queued', mailId });
    expect(results).toContainEqual({ outcome: 'duplicate', delivery: 'queued' });
    const winner = attempts[results.findIndex(result => result.outcome === 'queued')];
    expect(wake).toHaveBeenCalledExactlyOnceWith(mailId);
    expect(await wake.mock.results[0].value).toEqual({
      decision: [{ status: 'answered', delivery: 'queued', answers: winner.answers }],
      mail: [{ id: mailId, job_id: custody.jobId, task_index: custody.taskIndex, thread_id: custody.threadId,
        generation: custody.generation, message: winner.body }],
    });
    await expect(settlement.settle({ ...input, answers: [{ question: input.record.title, selected: ['different'] }] }))
      .resolves.toEqual({ outcome: 'conflict' });
    expect(await fixture.mailbox.pendingMessagesForThread(custody.threadId)).toEqual([]);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it('records unavailable for a replacement generation without routing to it', async() => {
    // risk: an answer escapes to a successor that reused the same slot and thread
    const { input, custody, mailId } = await fixture.seed(3);
    const wake = vi.fn(async() => 'deferred' as const);
    const settlement = fixture.settlement({ wake });
    await expect(settlement.settle({ ...input, record: { ...input.record, askerCustody: undefined } }))
      .resolves.toEqual({ outcome: 'unproven-custody' });
    expect(await fixture.decision(input.record.id)).toEqual([{ status: 'pending', delivery: null, answers: null }]);
    await expect(settlement.settle(input)).resolves.toEqual({ outcome: 'unavailable' });
    await expect(settlement.settle(input)).resolves.toEqual({ outcome: 'duplicate', delivery: 'unavailable' });
    expect(await fixture.decision(input.record.id)).toEqual([{ status: 'answered', delivery: 'unavailable', answers: input.answers }]);
    expect(await fixture.mail(mailId)).toEqual([]);
    expect(await fixture.mailbox.pendingMessagesForThread(custody.threadId)).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
  });
});
