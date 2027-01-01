// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { WorkspaceRemovalGateHold } from './AgentContainerWakeBindings';
import { AgentContainerAlreadyRunningError } from './AgentContainerWorkspaceRecovery';

import type { AgentWorkspaceRemovalGatePort, ContainerBeforeStopHook, ContainerStopReason } from './AgentContainerWakeTypes';

/**
 * Every kind of container close. Only the five stop reasons in ContainerStopReason reach the
 * before-stop hook; dispose, shutdown, and an already-disappeared container do not.
 */
export type ContainerCloseKind = ContainerStopReason | 'container-disappeared' | 'dispose' | 'shutdown';

/**
 * Maps the launcher's free-form close reason onto a close kind, and decides which kinds run the
 * before-stop hook. Close reasons in use (all explicit except the abort path):
 *  - 'delegated-task-parked' (ParkedContainerLifecycle.park) -> park
 *  - 'delegated-job-completed' / 'delegated-job-finished' (spawn_agent finish), 'new-conversation' -> close
 *  - 'conversation-idle-timeout' -> idle; '*fail*', '*stop*' -> stop; 'container-disappeared' stays distinct
 *  - 'service-dispose' -> dispose; '*shutdown*' / '*quit*' -> shutdown
 *  - 'lifecycle-abort', and 'lifecycle-close': the launcher's DEFAULT reason, which only the
 *    abort listener and the aborted-before-start path use (every other caller passes its own) -> abort
 * The composite hook runs for park/close/idle/stop/abort. Its expensive dependency reclaim is
 * gated to park/close, while the bounded Yarn cache sweep also runs on idle/stop/abort.
 * Dispose, shutdown and container-disappeared skip both hooks.
 */
export class ContainerStopReasonPolicy {
  static readonly DEFAULT_CLOSE_REASON = 'lifecycle-close';
  static readonly BEFORE_STOP_KINDS: ReadonlySet<ContainerCloseKind> = new Set<ContainerCloseKind>(['park', 'close', 'idle', 'stop', 'abort']);

  classify(reason: string): ContainerCloseKind {
    if (/shutdown|quit/i.test(reason)) return 'shutdown';
    if (/dispose/i.test(reason)) return 'dispose';
    if (/abort/i.test(reason) || reason === ContainerStopReasonPolicy.DEFAULT_CLOSE_REASON) return 'abort';
    if (/park/i.test(reason)) return 'park';
    if (reason === 'container-disappeared') return 'container-disappeared';
    if (/idle/i.test(reason)) return 'idle';
    if (/stop|disappeared|fail/i.test(reason)) return 'stop';
    return 'close';
  }

  runsBeforeStop(kind: ContainerCloseKind): kind is ContainerStopReason {
    return ContainerStopReasonPolicy.BEFORE_STOP_KINDS.has(kind);
  }
}

/**
 * The launcher-side steps that may meet a removal: hold the shared removal
 * gate from inventory through container start (so a removal and a launch of
 * the same persistence hash never overlap), inventory the retained container
 * (retrying while a removal that held the gate is still letting go of it), and
 * run the optional before-stop hook without ever failing close. A container
 * that was removed is never restored: the launch simply starts a fresh one.
 */
export class AgentContainerWakeFlow {
  static readonly ALREADY_RUNNING_RETRIES = 3;

  constructor(
    private readonly gate: AgentWorkspaceRemovalGatePort,
    private readonly logger: { warn(message: string): void },
    private readonly sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
    private readonly retryDelayMs = 2_000,
    private readonly stopReasons = new ContainerStopReasonPolicy(),
  ) {}

  /** Holds the gate for this hash until `release()`; no hash means nothing to serialise against. */
  async holdRemovalGate(persistenceHash: string | undefined): Promise<WorkspaceRemovalGateHold | undefined> {
    return persistenceHash ? WorkspaceRemovalGateHold.acquire(this.gate, persistenceHash) : undefined;
  }

  /**
   * A removal that held the gate when this wake arrived may have been
   * stopping the container; "already running" then means "not yet stopped",
   * so wait and retry. Without contention it is a real double resume.
   */
  async findRetained<T>(find: () => Promise<T>, removalWasInFlight: boolean): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await find();
      } catch (error) {
        if (!(error instanceof AgentContainerAlreadyRunningError) || !removalWasInFlight || attempt >= AgentContainerWakeFlow.ALREADY_RUNNING_RETRIES) throw error;
        this.logger.warn(`[AgentContainer] container still running right after a removal held its gate; retrying inventory (${ attempt + 1 }/${ AgentContainerWakeFlow.ALREADY_RUNNING_RETRIES })`);
        await this.sleep(this.retryDelayMs);
      }
    }
  }

  /** Runs bounded cleanup for every live stop reason, except dispose/shutdown/disappeared; never throws. */
  async beforeStop(hook: ContainerBeforeStopHook | undefined, ctx: { containerName: string; persistenceHash: string; reason: ContainerCloseKind } | undefined): Promise<void> {
    if (!hook || !ctx || !ctx.persistenceHash) return;
    const reason = ctx.reason;
    if (!this.stopReasons.runsBeforeStop(reason)) return;
    try {
      await hook.beforeStop({ containerName: ctx.containerName, persistenceHash: ctx.persistenceHash, reason });
    } catch (error) {
      this.logger.warn(`[AgentContainer] ${ ctx.containerName } before-stop hook failed (${ ctx.reason }): ${ String((error as Error)?.message ?? error).slice(0, 300) }`);
    }
  }
}
