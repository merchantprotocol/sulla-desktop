// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { HiddenTaskLauncher, type HiddenTaskLaunchRequest } from '../HiddenTaskLauncher';
import type { AgentJob, AgentJobTask } from '../../../tools/agents/jobRegistry';
import type { RemoteTaskLaunchAdapter, RemoteTaskLaunchRequest } from './RemoteJobExecutor';

export interface PreCreatedJobLaunchContext {
  parentChannel: 'remote';
  parentThreadId: string;
  parentDepth: number;
}

/** Public seam for the existing hidden runner to start a durable job/task without creating another job. */
export interface PreCreatedJobLauncher {
  launch(job: AgentJob, taskIndex: number, context: PreCreatedJobLaunchContext): Promise<void>;
}

/** Adapts executor tasks to the same HiddenTaskLauncher entry point used by spawn_agent. */
export class RemoteExecutorLaunchAdapter implements RemoteTaskLaunchAdapter {
  constructor(private readonly preCreatedJobLauncher: PreCreatedJobLauncher) {}

  launch(request: RemoteTaskLaunchRequest): Promise<void> {
    const task = request.job.tasks[request.taskIndex];
    if (!task) return Promise.reject(new RangeError(`Remote executor task ${ request.taskIndex } is missing from ${ request.job.jobId }.`));
    const hiddenRequest: HiddenTaskLaunchRequest<AgentJobTask, Record<string, unknown>, never> = {
      tasks: [task],
      input: {
        jobId: request.job.jobId,
        taskIndex: request.taskIndex,
        threadId: request.threadId,
        visibility: 'hidden',
        async: true,
      },
      parent: {
        parentChannel: 'remote',
        parentThreadId: request.parentThreadId,
        parentAgentId: request.job.parentAgentId,
        parentDepth: request.parentDepth,
      },
      decisions: [],
    };
    return HiddenTaskLauncher.launch(hiddenRequest, () => {
      // TODO(manager): wire this port to SpawnAgentWorker.launchPreCreated(job, taskIndex, context) at merge time.
      return this.preCreatedJobLauncher.launch(request.job, request.taskIndex, {
        parentChannel: 'remote',
        parentThreadId: request.parentThreadId,
        parentDepth: request.parentDepth,
      });
    });
  }
}
