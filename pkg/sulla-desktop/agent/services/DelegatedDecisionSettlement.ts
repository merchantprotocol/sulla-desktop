// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DecisionAskerCustody, DecisionRecord } from '@pkg/shared/decisions';
import type { PoolClient } from 'pg';

import type { AgentJobMessagingRepository } from '../app/Repositories/AgentJobMessagingRepository';
import { appendDecisionAnswerWith } from '../database/models/ConversationThreadStore';
import type { PostgresClient } from '../database/PostgresClient';
import type { DelegatedDecisionWakeAdapter } from './DelegatedDecisionWakeAdapter';

type Transaction = Pick<PoolClient, 'query'>;
type Delivery = 'queued' | 'unavailable';

export type DelegatedDecisionSettlementResult =
  | { outcome: 'queued'; mailId: string }
  | { outcome: 'unavailable' }
  | { outcome: 'duplicate'; delivery: Delivery | 'processing' | 'delivered' }
  | { outcome: 'conflict' }
  | { outcome: 'unproven-custody' };

export interface DelegatedDecisionAnswer {
  readonly record: DecisionRecord;
  readonly answers: NonNullable<DecisionRecord['answers']>;
  readonly body: string;
}

/** The repository owns decision authority and the single-winner compare-and-set. */
export interface DelegatedDecisionAnswerCAS {
  /**
   * Fence by question ID, conversation, exact persisted custody and the applicable
   * decision status/attempt/answerer authority, channel and requestedBy identity.
   * Persist the answer as queued.
   * Only return duplicate for a matching, already-settled delegated answer.
   */
  recordQueued(tx: Transaction, input: DelegatedDecisionAnswer, custody: DecisionAskerCustody): Promise<
    { outcome: 'applied' } | Extract<DelegatedDecisionSettlementResult, { outcome: 'duplicate' | 'conflict' }>
  >;

  /** Change the winner's queued receipt to unavailable without releasing the transaction. */
  markUnavailable(tx: Transaction, decisionId: string, custody: DecisionAskerCustody): Promise<boolean>;
}

/**
 * Settles an authorized delegated answer without using the generic task mailbox.
 *
 * Cutover (after the delegated custody/authority work lands): in
 * LateDecisionAnswerHandler.handle, replace the taskForThread/payload lookup and
 * handleJobAnswer dispatch before queueLateAnswer. Send only verified delegated
 * records here with normalized answers and the LateDecisionAnswerEnvelope body.
 * Supply a production CAS fencing the persisted askerCustody and recipient,
 * status/attempt and verified answerer authority, plus the exact-custody wake
 * adapter. Legacy/ambiguous delegated records must not fall through to chat mail.
 */
export class DelegatedDecisionSettlement {
  constructor(
    private readonly database: Pick<PostgresClient, 'transaction'>,
    private readonly decisions: DelegatedDecisionAnswerCAS,
    private readonly mailbox: Pick<AgentJobMessagingRepository, 'enqueueDecisionMessage'>,
    private readonly wake: Pick<DelegatedDecisionWakeAdapter, 'wake'>,
    private readonly appendTranscript = appendDecisionAnswerWith,
  ) {}

  async settle(input: DelegatedDecisionAnswer): Promise<DelegatedDecisionSettlementResult> {
    const custody = this.originalCustody(input.record);
    if (!custody) return { outcome: 'unproven-custody' };

    const result = await this.database.transaction<DelegatedDecisionSettlementResult>(async tx => {
      // Lock order: decision CAS, owning job and private mail, then transcript.
      const decision = await this.decisions.recordQueued(tx, input, custody);
      if (decision.outcome !== 'applied') return decision;

      const { record, answers } = input;
      const { requestedBy, channel } = record;
      const originalAgent = typeof requestedBy?.agentId === 'string' && requestedBy.agentId.trim() && channel &&
        requestedBy.jobId === custody.jobId && requestedBy.taskIndex === custody.taskIndex ? requestedBy.agentId : null;

      // Keep the answer on an unavailable route, but never commit a partial
      // delivery (including private mail for a missing or relinked transcript).
      await tx.query('SAVEPOINT delegated_answer_delivery');
      const mail = await this.mailbox.enqueueDecisionMessage(tx, record.id, custody, input.body, {
        requireNew: true, expectedAgentId: originalAgent,
      });
      if (mail.state === 'pending' && originalAgent) {
        const append = await this.appendTranscript(tx, custody.threadId, {
          decisionId: record.id,
          kind: 'notice',
          text: `Answer to "${ record.title }": ${ answers.map(answer => `${ answer.question }: ${ answer.selected.join(', ') }`).join('; ') }`,
          createdAt: record.settledAt ?? record.route?.history?.findLast(event => event.action === 'answered')?.at ?? Date.now(),
        }, (agentId, channelId) => agentId === originalAgent && (channelId === null || channelId === channel));
        if (append !== 'unavailable') {
          await tx.query('RELEASE SAVEPOINT delegated_answer_delivery');
          return { outcome: 'queued', mailId: mail.id };
        }
      } else if (mail.state !== 'pending' && mail.state !== 'unavailable') {
        throw new Error('Delegated decision settlement could not establish a durable receipt');
      }
      await tx.query('ROLLBACK TO SAVEPOINT delegated_answer_delivery');
      await tx.query('RELEASE SAVEPOINT delegated_answer_delivery');

      // Unavailability is a durable answer without delivery. Query errors
      // instead escape the outer transaction and roll back all three writes.
      if (!await this.decisions.markUnavailable(tx, record.id, custody)) {
        throw new Error('Delegated decision settlement could not establish a durable receipt');
      }
      return { outcome: 'unavailable' };
    });

    if (result.outcome === 'queued') {
      // Do not await dispatch (it may need the receiver's run guard).
      const { mailId } = result;
      void Promise.resolve().then(() => this.wake.wake(mailId, custody)).catch(() => undefined);
    }
    return result;
  }

  private originalCustody(record: DecisionRecord): DecisionAskerCustody | undefined {
    const stored = record.askerCustody;
    if (record.kind !== 'question' || typeof record.id !== 'string' || !record.id || !stored
      || typeof stored.jobId !== 'string' || !stored.jobId || typeof stored.threadId !== 'string' || !stored.threadId
      || stored.threadId !== record.conversationId
      || !Number.isSafeInteger(stored.taskIndex) || stored.taskIndex < 0 || stored.taskIndex > 2_147_483_647
      || !Number.isSafeInteger(stored.generation) || stored.generation < 1 || stored.generation > 2_147_483_647) return;
    return Object.freeze({ jobId: stored.jobId, threadId: stored.threadId, taskIndex: stored.taskIndex, generation: stored.generation });
  }
}
