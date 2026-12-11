// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AgentContainerAlreadyRunningError } from './AgentContainerWorkspaceRecovery';
import { WorkspaceRemovalGateHold } from './AgentWorkspaceRestorePorts';

import type { AgentWorkspaceRemovalGatePort, ContainerBeforeStopHook, ContainerStopReason } from './AgentWorkspaceRestoreTypes';

/**
 * Every kind of container close. The hook-facing ContainerStopReason is the subset the
 * before-stop hook may see; abort, dispose and shutdown never reach it.
 */
export type ContainerCloseKind = ContainerStopReason | 'abort' | 'dispose' | 'shutdown';

/**
 * Maps the launcher's free-form close reason onto a close kind, and decides which kinds run the
 * before-stop hook. Close reasons in use (all explicit except the abort path):
 *  - 'delegated-task-parked' (ParkedContainerLifecycle.park) -> park
 *  - 'delegated-job-completed' / 'delegated-job-finished' (spawn_agent finish), 'new-conversation' -> close
 *  - 'conversation-idle-timeout' -> idle; 'container-disappeared', '*fail*', '*stop*' -> stop
 *  - 'service-dispose' -> dispose; '*shutdown*' / '*quit*' -> shutdown
 *  - 'lifecycle-abort', and 'lifecycle-close': the launcher's DEFAULT reason, which only the
 *    abort listener and the aborted-before-start path use (every other caller passes its own) -> abort
 * Only park and a normal finished close run the hook: on abort, dispose, shutdown or app quit
 * nobody should wait up to the hook budget, and idle/stop closes are left to the C1 idle pass.
 */
export class ContainerStopReasonPolicy {
  static readonly DEFAULT_CLOSE_REASON = 'lifecycle-close';
  static readonly BEFORE_STOP_KINDS: ReadonlySet<ContainerCloseKind> = new Set<ContainerCloseKind>(['park', 'close']);

  classify(reason: string): ContainerCloseKind {
    if (/shutdown|quit/i.test(reason)) return 'shutdown';
    if (/dispose/i.test(reason)) return 'dispose';
    if (/abort/i.test(reason) || reason === ContainerStopReasonPolicy.DEFAULT_CLOSE_REASON) return 'abort';
    if (/park/i.test(reason)) return 'park';
    if (/idle/i.test(reason)) return 'idle';
    if (/stop|disappeared|fail/i.test(reason)) return 'stop';
    return 'close';
  }

  runsBeforeStop(kind: ContainerCloseKind): kind is ContainerStopReason {
    return ContainerStopReasonPolicy.BEFORE_STOP_KINDS.has(kind);
  }
}

/**
 * The launcher-side steps of a wake that may meet a removal: hold the shared
 * removal gate, inventory the retained container (retrying while a removal
 * that held the gate is still letting go of it), and run the optional
 * before-stop hook without ever failing close.
 */
export class AgentWorkspaceRestoreWakeFlow {
  static readonly ALREADY_RUNNING_RETRIES = 3;

  constructor(
    private readonly gate: AgentWorkspaceRemovalGatePort,
    private readonly logger: { warn(message: string): void },
    private readonly sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
    private readonly retryDelayMs = 2_000,
    private readonly stopReasons = new ContainerStopReasonPolicy(),
  ) {}

  holdRemovalGate(persistenceHash: string): Promise<WorkspaceRemovalGateHold> {
    return WorkspaceRemovalGateHold.acquire(this.gate, persistenceHash);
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
        if (!(error instanceof AgentContainerAlreadyRunningError) || !removalWasInFlight || attempt >= AgentWorkspaceRestoreWakeFlow.ALREADY_RUNNING_RETRIES) throw error;
        this.logger.warn(`[WorkspaceRestore] container still running right after a removal held its gate; retrying inventory (${ attempt + 1 }/${ AgentWorkspaceRestoreWakeFlow.ALREADY_RUNNING_RETRIES })`);
        await this.sleep(this.retryDelayMs);
      }
    }
  }

  /** Runs the hook only for a park or a normal finished close (see ContainerStopReasonPolicy); never throws. */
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
