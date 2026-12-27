// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ProviderCliSnapshot } from '../../../shared/providerCliSelection';
import { ActiveContainerRecoveryRegistry } from '../../app/Services/ActiveContainerRecoveryRegistry';
import { throwIfAborted } from '../../services/AbortService';
import type { AgentContainerCleanupReceipt, AgentContainerLifecycle } from '../../services/AgentContainerLauncher';
import { acquireWhenReady, executeWithContainerLifecycleRecovery } from '../../services/ContainerLifecycleRecovery';
import { ParkedContainerLifecycle } from '../../services/ParkedContainerLifecycle';
import Logging from '@pkg/utils/logging';

export interface DelegatedContainerSessionContext {
  jobId: string;
  taskIndex: number;
  threadId: string;
  providerCliSnapshot?: ProviderCliSnapshot;
}

export interface DelegatedContainerSessionDependencies {
  recoveryTracker?: ActiveContainerRecoveryRegistry;
  executeWithRecovery?: typeof executeWithContainerLifecycleRecovery;
  acquireReady?: typeof acquireWhenReady;
  holdCliSnapshot?: (snapshot?: ProviderCliSnapshot) => Promise<{ release(): void }>;
  logger?: { warn(message: string): void };
}

/**
 * Owns one delegated task's container lifecycle across park/resume cycles and mid-turn
 * container lifecycle recovery.
 *
 * Mirrors BackendGraphWebSocketService's `executeWithContainerLifecycleRecovery` pattern:
 * when a container disappears or its capability lifecycle is lost mid-turn (or closed between
 * turns), the old lifecycle is closed and a brand-new lifecycle run is minted so the job
 * continues without ever reviving an old `(jti, run)`.
 */
export class DelegatedContainerLifecycleSession {
  private current?: AgentContainerLifecycle;
  private readonly recoveryTracker: ActiveContainerRecoveryRegistry;
  private readonly executeWithRecovery: typeof executeWithContainerLifecycleRecovery;
  private readonly acquireReady: typeof acquireWhenReady;
  private readonly holdCliSnapshot: (snapshot?: ProviderCliSnapshot) => Promise<{ release(): void }>;
  private readonly logger: { warn(message: string): void };

  constructor(
    initial: AgentContainerLifecycle,
    private readonly factory: () => Promise<AgentContainerLifecycle>,
    private readonly context: DelegatedContainerSessionContext,
    dependencies: DelegatedContainerSessionDependencies = {},
  ) {
    this.current = initial;
    this.recoveryTracker = dependencies.recoveryTracker ?? ActiveContainerRecoveryRegistry.shared;
    this.executeWithRecovery = dependencies.executeWithRecovery ?? executeWithContainerLifecycleRecovery;
    this.acquireReady = dependencies.acquireReady ?? acquireWhenReady;
    this.holdCliSnapshot = dependencies.holdCliSnapshot ?? (async snapshot => {
      const { providerCliCacheRuntime } = await import('@pkg/main/vmStorageRetention/ProviderCliCacheRuntime');
      return providerCliCacheRuntime.liveSnapshots.hold(snapshot);
    });
    this.logger = dependencies.logger ?? Logging.background;
  }

  /** Launch the initial container lifecycle under the recovery tracker and construct a session. */
  static async start(
    factory: () => Promise<AgentContainerLifecycle>,
    context: DelegatedContainerSessionContext,
    dependencies: DelegatedContainerSessionDependencies = {},
  ): Promise<DelegatedContainerLifecycleSession> {
    const tracker = dependencies.recoveryTracker ?? ActiveContainerRecoveryRegistry.shared;
    const initial = await tracker.track(context.threadId, () => factory());
    return new DelegatedContainerLifecycleSession(initial, factory, context, dependencies);
  }

  /** The live lifecycle's mode; `undefined` while parked (close is then a no-op). */
  get workspaceMode(): AgentContainerLifecycle['workspaceMode'] {
    return this.current?.workspaceMode;
  }

  /** Execute one delegated turn inside the current container lifecycle, recovering once on lifecycle loss. */
  execute<T>(action: () => T, signal?: AbortSignal): Promise<Awaited<T>> {
    return this.executeWithRecovery(
      () => this.acquire(signal),
      (lost, reason) => this.recover(lost, signal, reason),
      action,
    );
  }

  async park(): Promise<void> {
    if (!this.current) return;
    await this.current.close('delegated-task-parked', 'DelegatedContainerLifecycleSession.park');
    this.current = undefined;
  }

  async resume(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (this.current && !this.current.closed) return;
    await this.recoveryTracker.track(this.context.threadId, async() => {
      const stale = this.current;
      this.current = undefined;
      if (stale) {
        await stale.close('container-disappeared', 'DelegatedContainerLifecycleSession.resume')
          .catch(() => undefined);
      }
      throwIfAborted(signal);
      this.current = await this.acquireReady(() => this.factory(), () => {}, signal);
    });
  }

  /** Parks (stops) the container when this settlement parks the task; other settlements keep it. */
  async parkFor(settlement: string): Promise<void> {
    if (ParkedContainerLifecycle.releasesContainer(settlement)) await this.park();
  }

  /** Recreates the container after a wake from a settlement that released it. */
  async resumeFor(settlement: string, signal?: AbortSignal): Promise<void> {
    if (ParkedContainerLifecycle.releasesContainer(settlement)) await this.resume(signal);
  }

  async close(reason: string): Promise<AgentContainerCleanupReceipt | undefined> {
    return this.current?.close(reason, 'DelegatedContainerLifecycleSession.close');
  }

  private async acquire(signal?: AbortSignal): Promise<AgentContainerLifecycle> {
    throwIfAborted(signal);
    if (this.current && !this.current.closed) return this.current;
    if (this.current?.closed) return this.recover(this.current, signal);
    return this.recoveryTracker.track(this.context.threadId, async() => {
      const fresh = await this.acquireReady(() => this.factory(), () => {}, signal);
      this.current = fresh;
      return fresh;
    });
  }

  private async recover(
    lost: AgentContainerLifecycle,
    signal?: AbortSignal,
    reason = 'container-disappeared',
  ): Promise<AgentContainerLifecycle> {
    throwIfAborted(signal);
    return this.recoveryTracker.track(this.context.threadId, async() => {
      const recoveryHold = await this.holdCliSnapshot(this.context.providerCliSnapshot);
      try {
        if (this.current === lost) this.current = undefined;
        // The real reason matters: 'container-replaced' closes release-only and never stops the container.
        await lost.close(reason, 'DelegatedContainerLifecycleSession.recover')
          .catch(() => {
            this.logger.warn(`[spawn_agent] Failed to close lost container lifecycle for job ${ this.context.jobId }#${ this.context.taskIndex }`);
          });
        this.logger.warn(`[spawn_agent] Rebuilding lost container lifecycle for job ${ this.context.jobId }#${ this.context.taskIndex }; starting fresh lifecycle run (reason=${ reason })`);
        throwIfAborted(signal);
        const fresh = await this.acquireReady(() => this.factory(), () => {}, signal);
        this.current = fresh;
        return fresh;
      } finally {
        recoveryHold.release();
      }
    });
  }
}
