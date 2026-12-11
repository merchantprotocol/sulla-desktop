// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerWorkspaceInfo } from './AgentContainerWorkspaceLocator';
import type { DependencyReclaimer, DependencyReclaimLogger, DependencyReclaimTarget } from './AgentDependencyReclaimTypes';

/** Why a container is about to stop. */
export type ContainerBeforeStopReason = 'park' | 'close' | 'idle' | 'stop';

export interface ContainerBeforeStopContext {
  containerName:   string;
  persistenceHash: string;
  reason:          ContainerBeforeStopReason;
}

/**
 * Called by the container lifecycle (launcher close/stop) while the container still runs, just
 * before it records git state and stops it. Implementations must never throw and must stay bounded.
 */
export interface ContainerBeforeStopHook {
  beforeStop(ctx: ContainerBeforeStopContext): Promise<void>;
}

/** The lifecycle toggle and idle threshold, read fresh on every use (VmStorageMaintenanceSettings fits). */
export interface DependencyReclaimSettings {
  readonly agentLifecycleEnabled: boolean;
  readonly depsIdleMs:            number;
}

export interface DependencyReclaimSettingsPort {
  read(): Promise<DependencyReclaimSettings>;
}

/** The part of AgentContainerWorkspaceLocator the hook needs. */
export interface ContainerWorkspaceLookupPort {
  inspect(nameOrId: string): Promise<AgentContainerWorkspaceInfo | undefined>;
  targetFor(info: AgentContainerWorkspaceInfo): DependencyReclaimTarget | undefined;
}

/**
 * C2/C4 immediate: when a task parks, returns its result or otherwise stops, delete its deps and
 * build output at once, before the container stops (the in-container busy guard still applies, so a
 * background install is never cut). Top-level chats (C8) get the same cleanup; nothing here ever
 * removes a container. Errors are logged, never thrown, and the stop is held at most `budgetMs`.
 */
export class DependencyReclaimBeforeStopHook implements ContainerBeforeStopHook {
  static readonly DEFAULT_BUDGET_MS = 45_000;

  constructor(
    private readonly reclaimer: DependencyReclaimer,
    private readonly containers: ContainerWorkspaceLookupPort,
    private readonly settings: DependencyReclaimSettingsPort,
    private readonly logger: DependencyReclaimLogger,
    private readonly budgetMs = DependencyReclaimBeforeStopHook.DEFAULT_BUDGET_MS,
  ) {}

  async beforeStop(ctx: ContainerBeforeStopContext): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.budgetMs);
      (timer as { unref?: () => void }).unref?.();
    });
    const work = this.reclaim(ctx).catch((error) => {
      this.logger.warn(`[AgentDependencyReclaim] ${ ctx.containerName } ${ ctx.reason } reclaim failed: ${ (error as Error)?.message ?? String(error) }`);
    });
    try {
      if (await Promise.race([work.then(() => 'done' as const), budget]) === 'timeout') {
        this.logger.warn(`[AgentDependencyReclaim] ${ ctx.containerName } ${ ctx.reason } reclaim still running after ${ this.budgetMs } ms; stopping anyway`);
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async reclaim(ctx: ContainerBeforeStopContext): Promise<void> {
    if (!(await this.settings.read()).agentLifecycleEnabled) return;
    const info = await this.containers.inspect(ctx.containerName);
    if (!info?.running) return;
    const target = this.containers.targetFor(info);
    if (!target) {
      this.logger.info(`[AgentDependencyReclaim] ${ ctx.containerName } ${ ctx.reason }: no workspace root to reclaim`);
      return;
    }
    await this.reclaimer.reclaim({ ...target, label: `${ ctx.containerName } hash=${ ctx.persistenceHash } on ${ ctx.reason }` });
  }
}
