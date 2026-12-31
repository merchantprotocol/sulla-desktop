// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { RunawayAlarmCardPresenter } from './RunawayAlarmCardPresenter';
import { RunawayAlarmExemptionPolicy } from './RunawayAlarmExemptionPolicy';
import type { RunawayIncident } from './RunawayAlarmTypes';

export interface RunawayCardTarget { conversationId: string; channel: string }

/** Where the human sees Sulla's own notices: the default top-level Sulla chat. */
export interface RunawayCardTargetResolver { resolve(): Promise<RunawayCardTarget | undefined> }

/** True when a thread belongs to a delegated agent task (PendingDecisionRepository.taskForThread). */
export interface RunawayAgentThreadCheck { taskForThread(threadId: string): Promise<unknown> }

export interface RunawayCardDecisions {
  requestQuestion(input: Pick<DecisionRecord, 'conversationId' | 'channel' | 'title' | 'questions'> & Partial<Pick<DecisionRecord, 'payload'>>,
    signal?: AbortSignal, options?: { reuseOpenQuestion?: boolean; retireSuperseded?: boolean }): Promise<{ record: DecisionRecord }>;
}

/**
 * Raises the one non-blocking Decide card for an incident.
 *
 * Human-only by construction: the card is saved in the top-level Sulla chat,
 * and this sender refuses any thread that belongs to an agent task. For a
 * thread with no task, DecisionRouteResolver.resolve returns a single human
 * entry, so DecisionService sets no `route` and DecisionEscalationService
 * never starts — the card delivers zero agent messages.
 */
export class RunawayAlarmCardSender {
  constructor(
    private readonly decisions: RunawayCardDecisions,
    private readonly target: RunawayCardTargetResolver,
    private readonly agentThreads: RunawayAgentThreadCheck,
    private readonly presenter: RunawayAlarmCardPresenter,
    private readonly exemptions: RunawayAlarmExemptionPolicy = new RunawayAlarmExemptionPolicy(),
  ) {}

  /** The decision id when the card was saved; undefined when no human chat target exists yet (retried later). */
  async send(incident: RunawayIncident): Promise<string | undefined> {
    // Subconscious memory writers never get a card (their empty turns are normal); nothing is saved.
    if (this.exemptions.isExempt(incident)) return undefined;
    const target = await this.target.resolve();
    if (!target?.conversationId || !target.channel) return undefined;
    if (await this.agentThreads.taskForThread(target.conversationId)) {
      throw new Error(`Runaway alarm card target ${ target.conversationId } is an agent task thread; refusing so no agent is messaged.`);
    }
    const text = this.presenter.card(incident);
    const { record } = await this.decisions.requestQuestion({
      conversationId: target.conversationId,
      channel:        target.channel,
      title:          text.title,
      questions:      [{
        question: text.question,
        header:   'Runaway alarm',
        task:     false,
        options:  [
          { label: 'Keep it stopped', description: 'Leave the agent stopped. Nothing restarts it on its own.' },
          { label: 'Noted', description: 'Close this card. You can restart the work yourself later.' },
        ],
      }],
      payload: { runawayAlarm: { incidentId: incident.id, rule: incident.rule, jobId: incident.jobId, threadId: incident.threadId } },
    // retireSuperseded:false — this card is a system notice in the human's Sulla chat; it must
    // never auto-close an unrelated open question there (QuestionChatSyncService.retireSuperseded).
    }, undefined, { reuseOpenQuestion: true, retireSuperseded: false });
    return record.id;
  }
}
