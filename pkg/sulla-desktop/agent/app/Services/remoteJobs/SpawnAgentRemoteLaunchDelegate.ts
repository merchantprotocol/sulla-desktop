// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { SpawnAgentWorker, type SpawnTask } from '../../../tools/agents/spawn_agent';
import type { TabVisibilityDecision } from '../../../services/TabVisibilityResolver';
import type { HiddenTaskLaunchRequest } from '../HiddenTaskLauncher';
import type { RemoteTaskLaunchRequest } from './RemoteJobExecutor';
import type { RemoteHiddenTaskLaunchRequest, RemoteHiddenTaskLaunchDelegate } from './HiddenTaskRemoteLaunchAdapter';

/** Delegates admitted executor work to the normal hidden agent runner on this Mac. */
export class SpawnAgentRemoteLaunchDelegate implements RemoteHiddenTaskLaunchDelegate {
  async launchExecutorTask(request: RemoteTaskLaunchRequest, hiddenRequest: RemoteHiddenTaskLaunchRequest): Promise<void> {
    const worker = new SpawnAgentWorker();
    await worker.launchRemoteExecutorTask({
      job: request.job,
      taskIndex: request.taskIndex,
      parentThreadId: request.parentThreadId,
    }, hiddenRequest as HiddenTaskLaunchRequest<SpawnTask, Record<string, unknown>, TabVisibilityDecision>);
  }
}
