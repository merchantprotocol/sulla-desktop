// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { HiddenTaskLauncher, type HiddenTaskLaunchRequest } from '../HiddenTaskLauncher';
import type { RemoteJobSpawnBody } from './RemoteJobProtocol';
import type { RemoteTaskLaunchAdapter, RemoteTaskLaunchRequest } from './RemoteJobExecutor';

export type RemoteHiddenTaskLaunchRequest = HiddenTaskLaunchRequest<
  RemoteJobSpawnBody['task'],
  Record<string, unknown>,
  never
>;

/** Narrow bridge to the same HiddenTaskLauncher used by spawn_agent; the delegate owns runner/container admission. */
export interface RemoteHiddenTaskLaunchDelegate {
  /** Resolves when admission is handed off; it must not wait for the runner or container to finish booting. */
  launchExecutorTask(request: RemoteTaskLaunchRequest, hiddenRequest: RemoteHiddenTaskLaunchRequest): Promise<void>;
}

export class HiddenTaskRemoteLaunchAdapter implements RemoteTaskLaunchAdapter {
  constructor(private readonly delegate: RemoteHiddenTaskLaunchDelegate) {}

  launch(request: RemoteTaskLaunchRequest): Promise<void> {
    const hiddenRequest: RemoteHiddenTaskLaunchRequest = {
      tasks: [request.task],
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
    return HiddenTaskLauncher.launch(hiddenRequest, value => this.delegate.launchExecutorTask(request, value));
  }
}
