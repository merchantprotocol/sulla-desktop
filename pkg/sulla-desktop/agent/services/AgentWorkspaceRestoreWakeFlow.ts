// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AgentContainerAlreadyRunningError } from './AgentContainerWorkspaceRecovery';
import { WorkspaceRemovalGateHold } from './AgentWorkspaceRestorePorts';

import type { AgentWorkspaceRemovalGatePort, ContainerBeforeStopHook, ContainerStopReason } from './AgentWorkspaceRestoreTypes';

/** Maps the launcher's free-form close reason onto the before-stop hook's reasons. */
export class ContainerStopReasonPolicy {
  classify(reason: string): ContainerStopReason {
    if (/park/i.test(reason)) return 'park';
    if (/idle/i.test(reason)) return 'idle';
    if (/stop|abort|dispose|disappeared|fail/i.test(reason)) return 'stop';
    return 'close';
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

  async beforeStop(hook: ContainerBeforeStopHook | undefined, ctx: Parameters<ContainerBeforeStopHook['beforeStop']>[0] | undefined): Promise<void> {
    if (!hook || !ctx || !ctx.persistenceHash) return;
    try {
      await hook.beforeStop(ctx);
    } catch (error) {
      this.logger.warn(`[AgentContainer] ${ ctx.containerName } before-stop hook failed (${ ctx.reason }): ${ String((error as Error)?.message ?? error).slice(0, 300) }`);
    }
  }
}
