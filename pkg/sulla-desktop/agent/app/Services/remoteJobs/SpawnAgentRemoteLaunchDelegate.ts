// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { SpawnAgentWorker, type SpawnTask } from '../../../tools/agents/spawn_agent';
import type { TabVisibilityDecision } from '../../../services/TabVisibilityResolver';
import type { HiddenTaskLaunchRequest } from '../HiddenTaskLauncher';
import type { RemoteTaskLaunchRequest } from './RemoteJobExecutor';
import type { RemoteHiddenTaskLaunchRequest, RemoteHiddenTaskLaunchDelegate } from './HiddenTaskRemoteLaunchAdapter';

export interface SpawnAgentWorkerFactory {
  create(): Pick<SpawnAgentWorker, 'launchRemoteExecutorTask'>;
}

/** Delegates admitted executor work to the normal hidden agent runner on this Mac. */
export class SpawnAgentRemoteLaunchDelegate implements RemoteHiddenTaskLaunchDelegate {
  constructor(private readonly workers: SpawnAgentWorkerFactory) {}

  async launchExecutorTask(request: RemoteTaskLaunchRequest, hiddenRequest: RemoteHiddenTaskLaunchRequest): Promise<void> {
    await this.workers.create().launchRemoteExecutorTask({
      job: request.job,
      taskIndex: request.taskIndex,
      parentThreadId: request.parentThreadId,
    }, hiddenRequest as HiddenTaskLaunchRequest<SpawnTask, Record<string, unknown>, TabVisibilityDecision>);
  }
}
