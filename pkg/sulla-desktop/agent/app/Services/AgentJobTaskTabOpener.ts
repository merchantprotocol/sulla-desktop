// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentJob } from '../../tools/agents/jobRegistry';
import type { AgentStateService } from './AgentStateService';

/** Opens a task's existing thread, marking promotion only while its runner is live. */
export class AgentJobTaskTabOpener {
  constructor(
    private readonly states: Pick<AgentStateService, 'jobForWrite' | 'isLive'>,
    private readonly openHiddenTaskTab: (job: AgentJob, taskIndex: number, focus: boolean) => boolean,
    private readonly markTaskPromoted: (jobId: string, taskIndex: number) => Promise<unknown>,
  ) {}

  async open(jobId: string, parentThreadId: string, taskIndex: number): Promise<boolean> {
    if (!jobId || !parentThreadId || !Number.isInteger(taskIndex) || taskIndex < 0) return false;

    const job = await this.states.jobForWrite(jobId);
    const task = job?.tasks[taskIndex];
    if (!job || job.parentThreadId !== parentThreadId || !task?.threadId) return false;

    const isLive = this.states.isLive(job, task);
    const opened = this.openHiddenTaskTab(job, taskIndex, true);
    if (opened && isLive) await this.markTaskPromoted(jobId, taskIndex);
    return opened;
  }
}
