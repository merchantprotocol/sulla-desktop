// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob, AgentJobResult } from '../../tools/agents/jobRegistry';
import type { AcceptedCompletionReplayRoute, PendingCompletionSource } from './AgentCompletionRecoveryService';

/** Defers registry loading so completion-service construction cannot create an agent-provider import cycle. */
export class PendingCompletionRegistrySource implements PendingCompletionSource {
  async getPendingCompletions(): Promise<AgentJob[]> {
    const { getPendingCompletions } = await import('../../tools/agents/jobRegistry');
    return getPendingCompletions();
  }

  async acceptedResult(job: AgentJob, taskIndex: number): Promise<AgentJobResult | undefined> {
    const task = job.tasks[taskIndex];
    if (!task || task.returnedAt === undefined) return undefined;
    if (task.acceptedResult) return task.acceptedResult;
    const { returnedJobResult } = await import('../../tools/agents/jobDelivery');
    return returnedJobResult(task, task.label || task.agentId, task.threadId ?? '');
  }

  async routeAccepted(job: AgentJob, taskIndex: number, result: AgentJobResult): Promise<AcceptedCompletionReplayRoute | undefined> {
    const { agentJobProvider } = await import('../Providers/AgentJobServiceProvider');
    return agentJobProvider.delivery.routeAccepted(job, taskIndex, result);
  }
}
