// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { JobLabelSource } from './TokenInsightsTypes';

interface JobLookup {
  job(jobId: string): Promise<{ tasks: Array<{ label?: string; threadId?: string }> } | undefined>;
}

/** Resolves human labels for a handful of job ids (top-N rows only) through AgentJobRepository. */
export class AgentJobLabelSource implements JobLabelSource {
  constructor(private readonly jobs: JobLookup) {}

  async labelsForJobs(refs: ReadonlyArray<{ jobId: string; threadId: string | null }>): Promise<Record<string, string | null>> {
    const entries = await Promise.all(refs.map(async(ref) => {
      const job = await this.jobs.job(ref.jobId).catch(() => undefined);
      const tasks = job?.tasks ?? [];
      const task = tasks.find((candidate) => ref.threadId && candidate.threadId === ref.threadId) ?? (tasks.length === 1 ? tasks[0] : undefined);
      const label = typeof task?.label === 'string' && task.label.trim() ? task.label.trim() : null;
      return [this.key(ref), label] as const;
    }));
    return Object.fromEntries(entries);
  }

  key(ref: { jobId: string; threadId: string | null }): string {
    return `${ref.jobId}|${ref.threadId ?? ''}`;
  }
}
