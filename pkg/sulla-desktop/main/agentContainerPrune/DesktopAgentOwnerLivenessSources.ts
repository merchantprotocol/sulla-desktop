// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ActiveContainerRecoveryRegistry } from '@pkg/agent/app/Services/ActiveContainerRecoveryRegistry';
import { probeAgentContainerRuntime } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import { launcherCapabilityLiveSet, type LauncherCapabilityLiveSet } from '@pkg/agent/services/LauncherCapabilityLiveSet';

import type { AgentContainerOwnerLivenessSources } from './AgentContainerOwnerLivenessGuard';

/**
 * Main-process adapter onto the live singletons epic B reads (AgentLivenessReconciler, the
 * launcher and the lifecycle verifier), so cleanup never keeps a second copy of liveness.
 */
export class DesktopAgentOwnerLivenessSources implements AgentContainerOwnerLivenessSources {
  constructor(
    private readonly liveSet: Pick<LauncherCapabilityLiveSet, 'hasLiveRun'> = launcherCapabilityLiveSet,
    private readonly recoveries: Pick<ActiveContainerRecoveryRegistry, 'isRecovering'> = ActiveContainerRecoveryRegistry.shared,
    private readonly probeRuntime: (jobId?: string, threadId?: string) => boolean | undefined = probeAgentContainerRuntime,
    // Loaded on first use, as agentsIpc does, so the WebSocket service stays out of this module's load order.
    private readonly executionOwned: (threadId: string) => Promise<boolean> = async threadId =>
      (await import('@pkg/agent/services/BackendGraphWebSocketService')).BackendGraphWebSocketService.isThreadOwnedForCleanup(threadId),
  ) {}

  hasLiveLifecycle(capabilityJti: string): boolean {
    return this.liveSet.hasLiveRun(capabilityJti);
  }

  runtimeBound(owner: { jobId: string } | { threadId: string }): boolean | undefined {
    return 'jobId' in owner ? this.probeRuntime(owner.jobId, undefined) : this.probeRuntime(undefined, owner.threadId);
  }

  isRecovering(threadId: string): boolean {
    return this.recoveries.isRecovering(threadId);
  }

  isExecutionOwned(threadId: string): Promise<boolean> {
    return this.executionOwned(threadId);
  }
}
