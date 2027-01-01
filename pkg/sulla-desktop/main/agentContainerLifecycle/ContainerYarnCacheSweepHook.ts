// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerExecPort } from '@pkg/agent/services/AgentWorkspaceGitStateRecorder';

import type { DependencyReclaimLogger } from './AgentDependencyReclaimTypes';
import type { ContainerBeforeStopContext, ContainerBeforeStopHook } from './ContainerBeforeStopHook';

/**
 * Clears the worker image's per-call Yarn caches (`/tmp/.cache/yarn/call.*`) before a container
 * stops. A stop kills any running `yarn` before its EXIT trap can delete its cache, and a parked
 * container would otherwise hold that cache (often several GB) on disk until it is removed.
 * Every Yarn call in the container is about to end with it, so the sweep clears them all.
 * Images without the sweep script fail the exec; that is logged and the stop goes on.
 */
export class ContainerYarnCacheSweepHook implements ContainerBeforeStopHook {
  static readonly SWEEP_COMMAND: readonly string[] = ['/usr/local/libexec/sulla-yarn-cache-sweep', '--all'];
  static readonly DEFAULT_TIMEOUT_MS = 10_000;

  constructor(
    private readonly containerExec: AgentContainerExecPort,
    private readonly logger: DependencyReclaimLogger,
    private readonly timeoutMs = ContainerYarnCacheSweepHook.DEFAULT_TIMEOUT_MS,
  ) {}

  async beforeStop(ctx: ContainerBeforeStopContext): Promise<void> {
    try {
      await this.containerExec.exec(ctx.containerName, [...ContainerYarnCacheSweepHook.SWEEP_COMMAND], this.timeoutMs);
    } catch (error) {
      this.logger.warn(`[AgentDependencyReclaim] ${ ctx.containerName } ${ ctx.reason } Yarn cache sweep failed: ${ (error as Error)?.message ?? String(error) }`);
    }
  }
}

/** Runs several before-stop hooks in order; each hook already bounds itself and never throws. */
export class SequentialContainerBeforeStopHook implements ContainerBeforeStopHook {
  constructor(private readonly hooks: readonly ContainerBeforeStopHook[]) {}

  async beforeStop(ctx: ContainerBeforeStopContext): Promise<void> {
    for (const hook of this.hooks) {
      await hook.beforeStop(ctx);
    }
  }
}
