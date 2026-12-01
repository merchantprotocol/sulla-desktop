// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionAskerCustody } from '@pkg/shared/decisions';

import type { AgentJob } from '../agents/jobRegistry';

interface QuestionAskerGraphMetadata {
  threadId: string;
  modelDecisionTask?: DecisionAskerCustody;
  delegatedJobId?: string;
  delegatedTaskIndex?: number;
  delegatedGeneration?: number;
}

interface QuestionAskerJobReader {
  job(jobId: string): Promise<AgentJob | undefined>;
}

/** Verify the runtime's launch stamp, not an identity supplied in tool arguments. */
export class QuestionAskerCustodyResolver {
  constructor(private readonly jobs: QuestionAskerJobReader = {
    async job(jobId) {
      const { agentJobProvider } = await import('../../app/Providers/AgentJobServiceProvider');
      return agentJobProvider.jobs.job(jobId);
    },
  }) {}

  async capture(metadata?: QuestionAskerGraphMetadata): Promise<DecisionAskerCustody | undefined> {
    const stamp = metadata?.modelDecisionTask;
    if (!metadata || (!stamp && !metadata.delegatedJobId)) return undefined;

    const invalid = 'The question caller no longer owns this delegated task generation.';
    if (!stamp) throw new Error(invalid);
    // Copy primitives before awaiting storage; later graph changes cannot retarget the ask.
    const { jobId, taskIndex, threadId, generation } = stamp;
    if (typeof jobId !== 'string' || !jobId || typeof threadId !== 'string' || !threadId || metadata.threadId !== threadId ||
      !Number.isSafeInteger(taskIndex) || taskIndex < 0 ||
      !Number.isSafeInteger(generation) || generation < 1 ||
      (metadata.delegatedJobId !== undefined && metadata.delegatedJobId !== jobId) ||
      (metadata.delegatedTaskIndex !== undefined && metadata.delegatedTaskIndex !== taskIndex) ||
      (metadata.delegatedGeneration !== undefined && metadata.delegatedGeneration !== generation)) {
      throw new Error(invalid);
    }

    const job = await this.jobs.job(jobId);
    const task = job?.tasks[taskIndex];
    if (job?.jobId !== jobId || (job.status !== 'running' && job.status !== 'parked') ||
      !task || (task.status !== 'running' && task.status !== 'parked') ||
      task.threadId !== threadId || (task.generation ?? 1) !== generation) {
      throw new Error(invalid);
    }

    return Object.freeze({ jobId, taskIndex, threadId, generation });
  }
}
