// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DecisionAskerCustody, DecisionRecord } from '@pkg/shared/decisions';
import type { PoolClient } from 'pg';

import type { AgentJobMessagingRepository } from '../app/Repositories/AgentJobMessagingRepository';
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
   * decision status/attempt/answerer authority. Persist the answer as queued.
   * Only return duplicate for a matching, already-settled delegated answer.
   */
  recordQueued(tx: Transaction, input: DelegatedDecisionAnswer, custody: DecisionAskerCustody): Promise<
    { outcome: 'applied' } | Extract<DelegatedDecisionSettlementResult, { outcome: 'duplicate' | 'conflict' }>
  >;

  /** Change the winner's queued receipt to unavailable without releasing the transaction. */
  markUnavailable(tx: Transaction, decisionId: string, custody: DecisionAskerCustody): Promise<boolean>;
}

/** Settles an authorized delegated answer without using the generic task mailbox. */
export class DelegatedDecisionSettlement {
  constructor(
    private readonly database: Pick<PostgresClient, 'transaction'>,
    private readonly decisions: DelegatedDecisionAnswerCAS,
    private readonly mailbox: Pick<AgentJobMessagingRepository, 'enqueueDecisionMessage'>,
    private readonly wake: Pick<DelegatedDecisionWakeAdapter, 'wake'>,
  ) {}

  async settle(input: DelegatedDecisionAnswer): Promise<DelegatedDecisionSettlementResult> {
    const custody = this.originalCustody(input.record);
    if (!custody) return { outcome: 'unproven-custody' };

    const result = await this.database.transaction<DelegatedDecisionSettlementResult>(async tx => {
      // Lock order: decision CAS, then owning job and decision mail.
      const decision = await this.decisions.recordQueued(tx, input, custody);
      if (decision.outcome !== 'applied') return decision;

      const mail = await this.mailbox.enqueueDecisionMessage(tx, input.record.id, custody, input.body);
      if (mail.state === 'pending') return { outcome: 'queued', mailId: mail.id };
      // Unavailable custody is a durable outcome, not an enqueue error.
      // Query failures propagate out of the transaction and roll back the CAS.
      // An already-claimed or consumed key cannot belong to this new winner.
      // Roll back instead of mutating the decision around an inconsistent key.
      if (mail.state !== 'unavailable' || !await this.decisions.markUnavailable(tx, input.record.id, custody)) {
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
