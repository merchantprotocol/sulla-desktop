// SPDX-License-Identifier: GPL-2.0-or-later
import { createHash } from 'node:crypto';

import { isWorkflowThreadId } from '../../shared/productOwnerWorkflow';
import type { ResultReference } from '../../shared/agentResults/AgentResultCard';
import type { AgentJob } from '../tools/agents/jobRegistry';
import type { JobLineageRootChatThreadFinder } from './TabVisibilityResolver';

interface WorkflowJobReader {
  job(jobId: string): Promise<AgentJob | undefined>;
}

/** Reads completed inline implementation artifacts only from the expected workflow and root chat. */
export class ProductOwnerWorkflowImplementationLookup {
  constructor(
    private readonly jobs: WorkflowJobReader,
    private readonly lineage: Pick<JobLineageRootChatThreadFinder, 'findRootChatThreadId'>,
  ) {}

  async completedImplementation(ref: ResultReference | undefined, root: string) {
    if (!ref || !isWorkflowThreadId(ref.jobId) || !Number.isInteger(ref.taskIndex) || ref.taskIndex < 0) return undefined;
    const job = await this.jobs.job(ref.jobId);
    const task = job?.tasks[ref.taskIndex];
    if (!job || !task?.threadId || task.workflowStep !== 'implementation' || task.status !== 'completed'
        || await this.lineage.findRootChatThreadId(task.threadId) !== root) return undefined;
    return { task, inline: this.savedInlineImplementation(job, task.threadId) };
  }

  private savedInlineImplementation(job: AgentJob, threadId: string) {
    const saved = job.results?.find(result => result?.threadId === threadId && result.status === 'completed')?.result;
    const output = (saved as { output?: unknown } | undefined)?.output;
    // With a custom result schema, return_result stores the result fields directly.
    const artifact = this.namedInlineSource(output) ?? this.namedInlineSource(saved)
      ?? (typeof output === 'string' && output.trim() ? output : undefined)
      ?? (typeof saved === 'string' && saved.trim() ? saved : undefined);
    if (!artifact) return undefined;
    const bytes = Buffer.byteLength(artifact, 'utf8');
    if (bytes > 64 * 1024) return undefined;
    return {
      digest: createHash('sha256').update(artifact, 'utf8').digest('hex'),
      bytes,
      artifact,
    };
  }

  private namedInlineSource(value: unknown): string | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const fields = Object.entries(value).filter(([key, field]) =>
      ['source', 'code', 'function', 'html'].includes(key) && typeof field === 'string' && field.trim());
    if (!fields.length) return undefined;
    return fields.length === 1 ? fields[0][1] : JSON.stringify(Object.fromEntries(fields));
  }
}
