// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { agentCompletionProvider } from '../app/Providers/AgentCompletionServiceProvider';
import type { CompletionTransferSource, PendingCompletion } from '../app/Services/AgentCompletionInboxService';
import type { AgentJob } from '../tools/agents/jobRegistry';

export interface FailedManagerCompletionQueue {
  transfer(source: CompletionTransferSource, channel: string, threadId: string, completion: PendingCompletion): boolean;
}

/**
 * Salvages settled child completions that a terminal manager wake did not consume.
 * The child's identity (completion:<childJob>:<taskIndex>) is kept, so the
 * grandparent inbox, the recovery sweep and consumption acknowledgements all
 * dedupe against the same key; the orphan origin is a header field only.
 */
export class FailedManagerCompletionRerouter {
  constructor(private readonly queue: FailedManagerCompletionQueue = agentCompletionProvider.inbox) {}

  async route(manager: AgentJob, taskIndex: number, failureReason: string, entries: PendingCompletion[]): Promise<void> {
    if (!manager.parentThreadId) return;
    const channel = manager.parentChannel || 'sulla-desktop';
    const header = `orphaned from failed manager ${ manager.jobId }#${ taskIndex }: ${ failureReason }`;
    const threadId = manager.tasks?.[taskIndex]?.threadId;
    for (const entry of entries) {
      const source: CompletionTransferSource = { threadId, claimed: entry };
      const results = entry.results.map(result => ({ ...result, output: `[${ header }]\n\n${ result.output }` }));
      const moved = this.queue.transfer(source, channel, manager.parentThreadId, {
        ...entry,
        results,
        failureReason: undefined,
        orphanedFrom: { managerJobId: manager.jobId, taskIndex, reason: failureReason },
      });
      if (!moved) console.log(`[FailedManagerCompletionRerouter] ${ entry.jobId }#${ entry.taskIndex } not rerouted from ${ manager.jobId }#${ taskIndex }: already consumed, queued or owned elsewhere`);
    }
  }
}
