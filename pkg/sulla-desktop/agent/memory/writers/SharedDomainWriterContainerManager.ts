// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DomainWriterIdentity } from '../../../shared/DomainWriterIdentity';
import { DomainMemoryToolCatalog } from '../../tools/domainmemory/DomainMemoryToolCatalog';
import { ContainerLifecycleLostError, isContainerLifecycleLost } from '../../languagemodels/cliFaultRecovery';
import { InfrastructureFailure } from '../../languagemodels/providerRecovery';
import type { BaseThreadState } from '../../nodes/Graph';
import type {
  AgentContainerLifecycle,
  AgentContainerLifecycleRun,
  AgentContainerResourceLimits,
} from '../../services/AgentContainerLauncher';
import type { WriterLogger, WriterTimerPort } from './DomainWriterContracts';
import { NodeWriterTimers } from './DomainWriterRuntimeAdapters';
import {
  DomainMemoryWriterDefinitionConfig,
  type DomainMemoryWriterDefinitionConfigPort,
} from './DomainMemoryWriterDefinitionConfig';

/** Exact Docker labels identifying a container owned by the shared domain memory writer. */
export interface WriterContainerOrphanFilter {
  readonly workloadLabel: string;
  readonly jobIdLabel:    string;
}

/** Injectable Docker reconciliation port for cleaning up orphaned writer containers on startup. */
export interface WriterContainerOrphanReconcilerPort {
  reconcileOrphans(activeContainerNames: ReadonlySet<string>): Promise<number>;
}

/** Injectable callback invoked on container recreate, close, or crash recovery to reset domain sessions. */
export type WriterDomainSessionResetter = (threadIds: readonly string[], reason: string) => Promise<void>;

/** Request parameters for running a single domain memory writer turn inside the shared container. */
export interface SharedWriterContainerTurnRequest {
  /** Domain writer thread id tracked for clean session resets across container recreates/crashes. */
  readonly threadId:          string;
  /** Resolved provider id from the triggering turn's Subconscious candidate (never hardcoded). */
  readonly provider:          string;
  /** Optional required container binaries derived from resolved candidate capabilities. */
  readonly requiredBinaries?: ReadonlySet<string>;
  /** Per-turn abort signal (isolated from the manager's shared container launch controller). */
  readonly signal?:           AbortSignal;
}

export interface SharedDomainWriterContainerManagerOptions {
  readonly definitionConfig?:    DomainMemoryWriterDefinitionConfigPort;
  readonly createLifecycle?:     (run: AgentContainerLifecycleRun) => Promise<AgentContainerLifecycle>;
  readonly orphanReconciler?:    WriterContainerOrphanReconcilerPort;
  readonly resetDomainSessions?: WriterDomainSessionResetter;
  readonly maxConcurrentTurns?:  number;
  readonly idleTimeoutMs?:       number;
  readonly resourceLimits?:      AgentContainerResourceLimits;
  readonly timers?:              WriterTimerPort;
  readonly logger?:              WriterLogger;
}

interface SemaphoreWaiter {
  resolve: (release: () => void) => void;
  reject:  (error: Error) => void;
  signal?: AbortSignal;
  onAbort: () => void;
}

/**
 * Bounded FIFO semaphore preventing OOM spikes inside the single shared writer
 * container while honoring each queued domain's AbortSignal immediately.
 */
class BoundedTurnSemaphore {
  private inFlight = 0;
  private readonly queue: SemaphoreWaiter[] = [];

  constructor(private readonly maxConcurrent: number) {}

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(BoundedTurnSemaphore.abortError('Domain memory writer turn aborted before acquiring container slot'));
    }
    if (this.inFlight < this.maxConcurrent) {
      this.inFlight++;
      return Promise.resolve(this.createRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = {
        resolve,
        reject,
        signal,
        onAbort: () => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(BoundedTurnSemaphore.abortError('Domain memory writer turn aborted while queued for shared container'));
        },
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        next.signal?.removeEventListener('abort', next.onAbort);
        if (next.signal?.aborted) continue;
        next.resolve(this.createRelease());
        return;
      }
      this.inFlight = Math.max(0, this.inFlight - 1);
    };
  }

  private static abortError(message: string): Error {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
  }
}

/**
 * Default startup orphan reconciler querying Docker for pre-existing containers
 * matching exact labels `com.sulla.workload=agent` and
 * `com.sulla.job-id=domain-memory-writer` not owned by this manager.
 */
export class GuestWriterContainerOrphanReconciler implements WriterContainerOrphanReconcilerPort {
  static readonly FILTER: WriterContainerOrphanFilter = Object.freeze({
    workloadLabel: 'com.sulla.workload=agent',
    jobIdLabel:    `com.sulla.job-id=${ DomainWriterIdentity.JOB_ID }`,
  });

  private readonly logger: WriterLogger;

  constructor(logger: WriterLogger = GuestWriterContainerOrphanReconciler.defaultLogger()) {
    this.logger = logger;
  }

  async reconcileOrphans(activeContainerNames: ReadonlySet<string>): Promise<number> {
    const { GuestDockerRuntimeDriver } = await import('../../services/AgentContainerLauncher');
    const driver = new GuestDockerRuntimeDriver();
    const containers = await driver.listByLabels([
      GuestWriterContainerOrphanReconciler.FILTER.workloadLabel,
      GuestWriterContainerOrphanReconciler.FILTER.jobIdLabel,
    ]);
    let removed = 0;

    for (const container of containers) {
      const ref = container?.ID ?? container?.Id ?? container?.Names;
      if (!ref) continue;
      try {
        const details = await driver.inspect(ref);
        const labels = details?.Config?.Labels ?? {};
        if (labels['com.sulla.workload'] !== 'agent' || labels['com.sulla.job-id'] !== DomainWriterIdentity.JOB_ID) {
          continue;
        }
        const name = String(details?.Name ?? container?.Names ?? '').replace(/^\//, '');
        if (name && activeContainerNames.has(name)) continue;
        const containerId = String(details?.Id ?? ref);
        if (details?.State?.Running === true || details?.State?.Status === 'running') {
          await driver.stop(containerId, 5);
        }
        await driver.remove(containerId, true);
        removed++;
      } catch (error) {
        this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
          event:     'orphan_writer_container_cleanup_failed',
          container: String(ref),
          error:     error instanceof Error ? error.message : String(error),
        }) }`);
      }
    }

    if (removed > 0) {
      this.logger.info(`[MemoryWriter] ${ JSON.stringify({
        event:   'orphan_writer_containers_reconciled',
        removed,
      }) }`);
    }
    return removed;
  }

  private static defaultLogger(): WriterLogger {
    return {
      info: (...args: unknown[]) => console.info(...args),
      warn: (...args: unknown[]) => console.warn(...args),
    };
  }
}

/**
 * Default per-domain session resetter clearing durable provider session IDs and
 * releasing any cached per-container MCP sessions when the shared container is
 * recreated, closed, or lost.
 */
export class DefaultWriterDomainSessionResetter {
  private readonly logger: WriterLogger;

  constructor(logger: WriterLogger = DefaultWriterDomainSessionResetter.defaultLogger()) {
    this.logger = logger;
  }

  async reset(threadIds: readonly string[], reason: string): Promise<void> {
    if (threadIds.length === 0) return;

    const [{ providerSessionStore }, { ContainerProviderSessionReset }, { agentContainerRuntimeRegistry }, { getMCPServerHost }] = await Promise.all([
      import('../../languagemodels/providerSessionStore'),
      import('../../services/AgentProviderWorkspace'),
      import('../../services/AgentContainerRuntimeRegistry'),
      import('@pkg/main/MCPServerHost'),
    ]);

    const providerReset = new ContainerProviderSessionReset(providerSessionStore);
    const mcpHost = getMCPServerHost() as unknown as {
      releaseContainerSession?: (leases: unknown, threadId: string) => void | Promise<void>;
    };
    const snapshot = agentContainerRuntimeRegistry.snapshot();
    const writerBindings = snapshot.bindings.filter(binding =>
      binding.jobId === DomainWriterIdentity.JOB_ID && binding.threadId === DomainWriterIdentity.OWNER_THREAD_ID,
    );

    for (const threadId of threadIds) {
      if (!threadId) continue;
      try {
        await providerSessionStore.deleteForThread(threadId);
      } catch (error) {
        this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
          event:    'writer_provider_session_delete_failed',
          threadId,
          reason,
          error:    error instanceof Error ? error.message : String(error),
        }) }`);
      }

      try {
        await providerReset.reset(threadId);
      } catch (error) {
        this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
          event:    'writer_container_session_reset_failed',
          threadId,
          reason,
          error:    error instanceof Error ? error.message : String(error),
        }) }`);
      }

      if (typeof mcpHost.releaseContainerSession === 'function') {
        for (const binding of writerBindings) {
          try {
            const leases = agentContainerRuntimeRegistry.sessionLeases(binding);
            if (leases) await mcpHost.releaseContainerSession(leases, threadId);
          } catch (error) {
            this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
              event:    'writer_mcp_session_release_failed',
              threadId,
              reason,
              error:    error instanceof Error ? error.message : String(error),
            }) }`);
          }
        }
      }
    }
  }

  private static defaultLogger(): WriterLogger {
    return {
      info: (...args: unknown[]) => console.info(...args),
      warn: (...args: unknown[]) => console.warn(...args),
    };
  }
}

/**
 * Owns at most ONE shared ephemeral non-root `subconscious-writer` container
 * for all eight singleton domain memory writers.
 *
 * Guarantees:
 * - Single-flight launch isolated behind the manager's own AbortController so
 *   one domain aborting never cancels container launch for sibling domains.
 * - OOM-safe bounded concurrency (`maxConcurrentTurns`, default 2) queueing
 *   additional domain turns while honoring each waiter's AbortSignal.
 * - Startup orphan reconciliation once per process for pre-existing containers
 *   carrying `com.sulla.workload=agent` + `com.sulla.job-id=domain-memory-writer`.
 * - Strictly scoped synthetic launch state derived from the shared definition's
 *   canonical 6 domain-memory tools (never `exec`, never hardcoded provider/model).
 * - Zero API-turn teardown flapping: teardown happens only on 15-minute unref'd
 *   idle timeout, explicit `close()`, or capability-based recreate when a
 *   required mounted binary is absent.
 * - Per-domain session reset across all tracked threadIds on container recreate,
 *   explicit close, or `ContainerLifecycleLostError` recovery.
 * - All acquisition/launch failures wrapped as `InfrastructureFailure` (while
 *   preserving `ContainerLifecycleLostError`) so outage backoff returns threads
 *   uncounted.
 */
export class SharedDomainWriterContainerManager {
  static readonly DEFAULT_MAX_CONCURRENT_TURNS = 2;
  static readonly DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;

  private readonly definitionConfig: DomainMemoryWriterDefinitionConfigPort;
  private readonly createLifecycle: (run: AgentContainerLifecycleRun) => Promise<AgentContainerLifecycle>;
  private readonly orphanReconciler: WriterContainerOrphanReconcilerPort;
  private readonly resetDomainSessions: WriterDomainSessionResetter;
  private readonly semaphore: BoundedTurnSemaphore;
  private readonly idleTimeoutMs: number;
  private readonly resourceLimits?: AgentContainerResourceLimits;
  private readonly timers: WriterTimerPort;
  private readonly logger: WriterLogger;

  private lifecycle: AgentContainerLifecycle | null = null;
  private launchPromise: Promise<AgentContainerLifecycle> | null = null;
  private launchAbortController: AbortController | null = null;
  private recreatePromise: Promise<AgentContainerLifecycle> | null = null;
  private closePromise: Promise<void> | null = null;
  private externalCloseGeneration = 0;
  private orphansReconciled = false;
  private reconcilePromise: Promise<number> | null = null;
  private activeTurns = 0;
  private recreating = false;
  private idleTimer: unknown = null;
  private readonly idleWaiters = new Set<() => void>();
  private readonly trackedThreadIds = new Set<string>();

  constructor(options: SharedDomainWriterContainerManagerOptions = {}) {
    const logger = options.logger ?? SharedDomainWriterContainerManager.defaultLogger();
    this.logger = logger;
    this.definitionConfig = options.definitionConfig ?? new DomainMemoryWriterDefinitionConfig(undefined, logger);
    this.createLifecycle = options.createLifecycle ?? (async run => {
      const { createAgentContainerLifecycle } = await import('../../services/AgentContainerLauncher');
      return createAgentContainerLifecycle(run);
    });
    this.orphanReconciler = options.orphanReconciler ?? new GuestWriterContainerOrphanReconciler(logger);
    const defaultResetter = new DefaultWriterDomainSessionResetter(logger);
    this.resetDomainSessions = options.resetDomainSessions ?? ((threadIds, reason) => defaultResetter.reset(threadIds, reason));
    const configuredMax = options.maxConcurrentTurns ?? SharedDomainWriterContainerManager.DEFAULT_MAX_CONCURRENT_TURNS;
    const boundedMax = Number.isFinite(configuredMax) ? Math.max(1, Math.floor(configuredMax)) : SharedDomainWriterContainerManager.DEFAULT_MAX_CONCURRENT_TURNS;
    this.semaphore = new BoundedTurnSemaphore(boundedMax);
    const configuredIdle = options.idleTimeoutMs ?? SharedDomainWriterContainerManager.DEFAULT_IDLE_TIMEOUT_MS;
    this.idleTimeoutMs = Number.isFinite(configuredIdle) && configuredIdle > 0
      ? configuredIdle
      : SharedDomainWriterContainerManager.DEFAULT_IDLE_TIMEOUT_MS;
    this.resourceLimits = options.resourceLimits;
    this.timers = options.timers ?? new NodeWriterTimers();
  }

  get activeTurnCount(): number {
    return this.activeTurns;
  }

  get hasLiveContainer(): boolean {
    return this.lifecycle !== null && this.lifecycle.closed !== true;
  }

  get currentContainerName(): string | null {
    return this.hasLiveContainer ? this.lifecycle!.containerName : null;
  }

  /**
   * Executes one domain writer turn inside the single shared non-root container,
   * bounded by `maxConcurrentTurns`, with signal-isolated single-flight launch,
   * capability-based recreate, and crash recovery.
   */
  async runInContainer<T>(
    request: SharedWriterContainerTurnRequest,
    action: (lifecycle: AgentContainerLifecycle) => Promise<T>,
  ): Promise<T> {
    if (!request.provider || !request.provider.trim()) {
      throw new InfrastructureFailure('Shared domain writer container requires a resolved provider id from the Subconscious role.');
    }
    const releaseSlot = await this.semaphore.acquire(request.signal);
    let enteredTurn = false;
    let activeLifecycle: AgentContainerLifecycle | null = null;

    try {
      activeLifecycle = await this.acquireLifecycle(request);
      if (request.signal?.aborted) {
        throw SharedDomainWriterContainerManager.abortError('Domain memory writer turn aborted before execution');
      }
      this.clearIdleTimer();
      this.activeTurns++;
      enteredTurn = true;
      if (request.threadId) {
        this.trackedThreadIds.add(request.threadId);
      }

      return await activeLifecycle.execute(() => action(activeLifecycle!));
    } catch (error) {
      if (activeLifecycle && isContainerLifecycleLost(error)) {
        await this.handleLifecycleLost(activeLifecycle);
        if (error instanceof ContainerLifecycleLostError) throw error;
        throw new ContainerLifecycleLostError(error);
      }
      throw error;
    } finally {
      if (enteredTurn) {
        this.activeTurns = Math.max(0, this.activeTurns - 1);
        if (this.activeTurns === 0) {
          this.notifyIdleWaiters();
          if (this.hasLiveContainer && !this.recreating && !this.closePromise) {
            this.scheduleIdleTimer();
          }
        }
      }
      releaseSlot();
    }
  }

  /**
   * Reconciles orphaned containers matching `com.sulla.workload=agent` and
   * `com.sulla.job-id=domain-memory-writer` once per process on first acquire.
   */
  reconcileOrphanedContainersOnce(): Promise<number> {
    if (this.orphansReconciled) return Promise.resolve(0);
    if (this.reconcilePromise) return this.reconcilePromise;

    const activeNames = new Set<string>();
    if (this.lifecycle?.containerName) activeNames.add(this.lifecycle.containerName);

    const run = this.orphanReconciler.reconcileOrphans(activeNames)
      .then(removed => {
        this.orphansReconciled = true;
        return removed;
      })
      .catch(error => {
        this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
          event: 'orphan_writer_container_reconciliation_failed',
          error: error instanceof Error ? error.message : String(error),
        }) }`);
        return 0;
      })
      .finally(() => {
        if (this.reconcilePromise === run) this.reconcilePromise = null;
      });

    this.reconcilePromise = run;
    return run;
  }

  /**
   * Builds the strictly scoped synthetic launch state used to provision the
   * shared container's capability token and MCP scopes (never `exec`, never
   * provider/model/effort pins).
   */
  async buildSyntheticLaunchState(): Promise<BaseThreadState> {
    const config = await this.definitionConfig.resolveConfig();
    const resolvedTools = DomainMemoryToolCatalog.intersectAllowed(config.allowedTools);

    return {
      messages: [],
      metadata: {
        action:                 'direct_answer',
        threadId:               DomainWriterIdentity.OWNER_THREAD_ID,
        wsChannel:              DomainWriterIdentity.SLUG,
        containerOwnerThreadId: DomainWriterIdentity.OWNER_THREAD_ID,
        agentId:                DomainWriterIdentity.SLUG,
        modelSlot:              'subconscious',
        mcpOnlyTools:           true,
        allowedToolNames:       resolvedTools,
        agent:                  {
          slug:  DomainWriterIdentity.SLUG,
          tools: resolvedTools,
        },
      } as unknown as BaseThreadState['metadata'],
    };
  }

  /**
   * Tears down the shared container cleanly (e.g. on idle timeout, definition
   * disable, recreate, or app shutdown) and resets all tracked domain sessions.
   */
  close(reason = 'manager-close'): Promise<void> {
    this.externalCloseGeneration++;
    return this.closeInternal(reason);
  }

  private closeInternal(reason: string): Promise<void> {
    if (this.closePromise) return this.closePromise;

    const closing = (async() => {
      this.clearIdleTimer();

      const inFlightAbort = this.launchAbortController;
      this.launchAbortController = null;
      if (inFlightAbort && !inFlightAbort.signal.aborted) {
        inFlightAbort.abort();
      }

      const pendingLaunch = this.launchPromise;
      if (pendingLaunch) {
        await pendingLaunch.catch(() => undefined);
      }

      // Reset tracked domain sessions before unregistering the container runtime so
      // per-container MCP session leases can still be located and released cleanly.
      await this.resetTrackedDomainSessions(reason);

      const current = this.lifecycle;
      this.lifecycle = null;
      if (current) {
        try {
          await current.close(reason, 'SharedDomainWriterContainerManager.close');
        } catch (error) {
          this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
            event:         'shared_writer_container_close_failed',
            containerName: current.containerName,
            reason,
            error:         error instanceof Error ? error.message : String(error),
          }) }`);
        }
      }
    })().finally(() => {
      if (this.closePromise === closing) this.closePromise = null;
    });

    this.closePromise = closing;
    return closing;
  }

  private async acquireLifecycle(request: SharedWriterContainerTurnRequest): Promise<AgentContainerLifecycle> {
    for (;;) {
      if (request.signal?.aborted) {
        throw SharedDomainWriterContainerManager.abortError('Domain memory writer turn aborted while acquiring shared container');
      }

      if (this.closePromise) {
        await this.raceWithCallerSignal(this.closePromise, request.signal);
        continue;
      }

      if (this.recreatePromise) {
        const recreated = await this.raceWithCallerSignal(this.recreatePromise, request.signal);
        if (recreated.closed !== true && !this.hasMissingRequiredBinary(recreated, request.requiredBinaries)) {
          return recreated;
        }
        continue;
      }

      const live = this.lifecycle;
      if (live && live.closed !== true) {
        const reuseCheck = live.verifyReusable ? await live.verifyReusable() : { reusable: true as const };
        if (!reuseCheck.reusable) {
          this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
            event:         'shared_writer_container_liveness_lost',
            containerName: live.containerName,
            reason:        reuseCheck.reason ?? 'capability-liveness-lost',
            ...(reuseCheck.detail ? { detail: reuseCheck.detail } : {}),
          }) }`);
          await this.handleLifecycleLost(live);
          continue;
        }
        if (!this.hasMissingRequiredBinary(live, request.requiredBinaries)) {
          return live;
        }
        const recreated = await this.raceWithCallerSignal(
          this.recreateForMissingBinary(request),
          request.signal,
        );
        this.assertRequiredBinariesMounted(recreated, request.requiredBinaries);
        return recreated;
      }

      if (live && live.closed === true) {
        await this.handleLifecycleLost(live);
      }

      const launched = await this.raceWithCallerSignal(
        this.launchSharedLifecycle(request),
        request.signal,
      );
      this.assertRequiredBinariesMounted(launched, request.requiredBinaries);
      return launched;
    }
  }

  private recreateForMissingBinary(request: SharedWriterContainerTurnRequest): Promise<AgentContainerLifecycle> {
    if (this.recreatePromise) return this.recreatePromise;

    const startGeneration = this.externalCloseGeneration;
    this.recreating = true;
    this.clearIdleTimer();

    const recreate = (async() => {
      await this.waitForZeroActiveTurns();
      if (this.externalCloseGeneration !== startGeneration) {
        throw new InfrastructureFailure('Shared domain writer container recreate was cancelled by close.');
      }
      await this.closeInternal('missing-required-binary');
      if (this.externalCloseGeneration !== startGeneration) {
        throw new InfrastructureFailure('Shared domain writer container recreate was cancelled by close.');
      }
      return await this.launchSharedLifecycle(request);
    })().finally(() => {
      this.recreating = false;
      if (this.recreatePromise === recreate) this.recreatePromise = null;
      if (this.activeTurns === 0 && this.hasLiveContainer && !this.closePromise) {
        this.scheduleIdleTimer();
      }
    });

    this.recreatePromise = recreate;
    return recreate;
  }

  private launchSharedLifecycle(request: SharedWriterContainerTurnRequest): Promise<AgentContainerLifecycle> {
    if (this.launchPromise) return this.launchPromise;

    this.clearIdleTimer();
    const managerAbort = new AbortController();
    this.launchAbortController = managerAbort;

    const launch = (async() => {
      await this.reconcileOrphanedContainersOnce();

      // Defensive invariant: never launch while an earlier container reference remains open.
      if (this.lifecycle) {
        const stale = this.lifecycle;
        this.lifecycle = null;
        await stale.close('replaced-before-launch', 'SharedDomainWriterContainerManager.launchSharedLifecycle').catch(() => undefined);
      }

      const launchState = await this.buildSyntheticLaunchState();
      const created = await this.createLifecycle({
        kind:                'standalone',
        profile:             'subconscious-writer',
        jobId:               DomainWriterIdentity.JOB_ID,
        taskIndex:           DomainWriterIdentity.TASK_INDEX,
        provider:            request.provider.trim(),
        providerCliSnapshot: undefined,
        requiredBinaries:    request.requiredBinaries,
        resourceLimits:      this.resourceLimits,
        state:               launchState,
        signal:              managerAbort.signal,
      });

      if (managerAbort.signal.aborted) {
        await created.close('manager-aborted-during-launch', 'SharedDomainWriterContainerManager.launchSharedLifecycle').catch(() => undefined);
        throw new InfrastructureFailure('Shared domain writer container launch was cancelled during shutdown.');
      }

      this.lifecycle = created;
      if (this.activeTurns === 0 && !this.recreating && !this.closePromise) {
        this.scheduleIdleTimer();
      }
      this.logger.info(`[MemoryWriter] ${ JSON.stringify({
        event:         'shared_writer_container_started',
        containerName: created.containerName,
        provider:      request.provider.trim(),
      }) }`);
      return created;
    })()
      .catch(error => {
        throw this.wrapAcquisitionError(error);
      })
      .finally(() => {
        if (this.launchPromise === launch) this.launchPromise = null;
        if (this.launchAbortController === managerAbort) this.launchAbortController = null;
      });

    this.launchPromise = launch;
    return launch;
  }

  private async handleLifecycleLost(lostLifecycle: AgentContainerLifecycle): Promise<void> {
    if (this.lifecycle !== lostLifecycle) return;
    await this.close('container-lifecycle-lost');
  }

  private async resetTrackedDomainSessions(reason: string): Promise<void> {
    if (this.trackedThreadIds.size === 0) return;
    const threadIds = [...this.trackedThreadIds];
    this.trackedThreadIds.clear();
    try {
      await this.resetDomainSessions(threadIds, reason);
    } catch (error) {
      this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
        event:       'shared_writer_session_reset_failed',
        reason,
        threadCount: threadIds.length,
        error:       error instanceof Error ? error.message : String(error),
      }) }`);
    }
  }

  private hasMissingRequiredBinary(
    lifecycle: AgentContainerLifecycle,
    requiredBinaries?: ReadonlySet<string>,
  ): boolean {
    if (!requiredBinaries || requiredBinaries.size === 0) return false;
    const mounted = lifecycle.mountedContainerBinaries;
    for (const binary of requiredBinaries) {
      if (!mounted || !mounted.has(binary)) return true;
    }
    return false;
  }

  private assertRequiredBinariesMounted(
    lifecycle: AgentContainerLifecycle,
    requiredBinaries?: ReadonlySet<string>,
  ): void {
    if (!requiredBinaries || requiredBinaries.size === 0) return;
    const mounted = lifecycle.mountedContainerBinaries;
    const missing = [...requiredBinaries].filter(binary => !mounted || !mounted.has(binary));
    if (missing.length > 0) {
      throw new InfrastructureFailure(
        `Shared domain writer container ${ lifecycle.containerName } is missing required mounted binaries: ${ missing.join(', ') }.`,
      );
    }
  }

  private wrapAcquisitionError(error: unknown): Error {
    if (error instanceof ContainerLifecycleLostError || error instanceof InfrastructureFailure) {
      return error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    return new InfrastructureFailure(
      `Shared domain writer container acquisition failed: ${ detail }`,
      error,
    );
  }

  private waitForZeroActiveTurns(): Promise<void> {
    if (this.activeTurns === 0) return Promise.resolve();
    return new Promise<void>(resolve => {
      this.idleWaiters.add(resolve);
    });
  }

  private notifyIdleWaiters(): void {
    if (this.idleWaiters.size === 0) return;
    const waiters = [...this.idleWaiters];
    this.idleWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  private scheduleIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = this.timers.set(() => {
      this.idleTimer = null;
      if (this.activeTurns === 0 && this.hasLiveContainer && !this.recreating) {
        void this.close('idle-timeout');
      }
    }, this.idleTimeoutMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      this.timers.clear(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private raceWithCallerSignal<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return operation;
    if (signal.aborted) {
      return Promise.reject(SharedDomainWriterContainerManager.abortError('Domain memory writer turn aborted while waiting for shared container'));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(SharedDomainWriterContainerManager.abortError('Domain memory writer turn aborted while waiting for shared container'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      operation.then(
        value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        error => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  private static abortError(message: string): Error {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
  }

  private static defaultLogger(): WriterLogger {
    return {
      info: (...args: unknown[]) => console.info(...args),
      warn: (...args: unknown[]) => console.warn(...args),
    };
  }
}
