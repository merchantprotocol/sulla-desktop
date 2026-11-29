// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';

/** A loaded workflow conversation that may be paused on a human decision. */
export interface WorkflowResumeThread {
  waitsOn(executionId: string, decisionId: string): boolean;
  /** Re-enter the workflow walker; it reads the decision's saved answer. False when it is not waiting on it. */
  resume(executionId: string, decisionId: string): boolean;
}

export interface WorkflowResumeThreads {
  /** The loaded workflow conversation for a thread, or undefined when it is not in memory. */
  find(threadId: string): WorkflowResumeThread | undefined;
}

/** The queued answer of a decision, claimed so the chat mailbox does not also deliver it as a message. */
export interface WorkflowResumeAnswers {
  startAnswers(inputs: { id: string; attempt: string }[], conversationId: string): Promise<string[]>;
  finishAnswers(inputs: { id: string; attempt: string }[], conversationId: string, completed: boolean): Promise<void>;
}

/**
 * Resumes a workflow when the human decision it is paused on is answered,
 * from the chat card or from Decide (both settle the same record and emit the
 * same change). The resume is keyed by workflow execution id + decision id and
 * happens exactly once:
 *   - a repeated change event for the same answer is ignored;
 *   - the queued answer is claimed with the mailbox's own compare-and-set, so
 *     it is never also delivered as a separate chat message;
 *   - the workflow clears its wait when it consumes the answer, so a late
 *     second trigger finds nothing to resume.
 * When the conversation is not loaded, nothing is claimed and the answer stays
 * queued: the mailbox wakes the conversation, and the walker consumes the same
 * saved answer on re-entry.
 */
export class WorkflowDecisionResumer {
  private readonly resumed = new Set<string>();
  private readonly inFlight = new Map<string, Promise<boolean>>();

  constructor(
    private readonly threads: WorkflowResumeThreads,
    private readonly answers: WorkflowResumeAnswers,
  ) {}

  /** True for an answered decision that a workflow asked for. */
  accepts(record: DecisionRecord): boolean {
    return !!this.link(record) && record.kind === 'question' && record.attention === 'answered' && Array.isArray(record.answers) && record.answers.length > 0;
  }

  /**
   * Resume the workflow paused on this decision. True when this resumer owns
   * the answer (resumed now or before); false leaves it to the chat mailbox.
   */
  handle(record: DecisionRecord): Promise<boolean> {
    const link = this.link(record);
    if (!link || !this.accepts(record)) return Promise.resolve(false);
    const key = `${ link.executionId }:${ record.id }`;
    if (this.resumed.has(key)) return Promise.resolve(true);
    const running = this.inFlight.get(key);
    if (running) return running;
    const attempt = this.resume(record, link.executionId, key).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, attempt);
    return attempt;
  }

  private async resume(record: DecisionRecord, executionId: string, key: string): Promise<boolean> {
    const thread = this.threads.find(record.conversationId);
    if (!thread?.waitsOn(executionId, record.id)) return false;
    const queued = record.answerDelivery === 'queued' && typeof record.answerAttempt === 'string' && record.answerAttempt
      ? [{ id: `decision-answer:${ record.id }`, attempt: record.answerAttempt }]
      : [];
    if (queued.length) {
      const claimed = await this.answers.startAnswers(queued, record.conversationId);
      // The mailbox already took it: its turn re-enters the walker, which consumes the same saved answer.
      if (claimed.length !== queued.length) { this.resumed.add(key); return true }
    }
    const resumed = thread.resume(executionId, record.id);
    if (queued.length) await this.answers.finishAnswers(queued, record.conversationId, true);
    this.resumed.add(key);
    return resumed || queued.length > 0;
  }

  private link(record: DecisionRecord): { executionId: string } | undefined {
    const executionId = record.payload?.workflowExecutionId;
    return record.payload?.workflowHumanInput && typeof executionId === 'string' && executionId ? { executionId } : undefined;
  }
}
