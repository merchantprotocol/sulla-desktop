// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AgentWorkspaceRemovalGateRegistry } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';

import type { AgentWorkspaceRemovalGatePort, ContainerBeforeStopHook } from './AgentContainerWakeTypes';

/**
 * A launch's hold on the removal gate. `runExclusive` takes a callback; a
 * launch spans many awaited steps, so this turns it into acquire/release.
 * `contended` tells whether a removal (or another launch) held the gate when
 * this launch arrived.
 */
export class WorkspaceRemovalGateHold {
  private constructor(private readonly releaseGate: () => void, private readonly settled: Promise<unknown>, readonly contended: boolean) {}

  static async acquire(gate: AgentWorkspaceRemovalGatePort, persistenceHash: string): Promise<WorkspaceRemovalGateHold> {
    const contended = gate.isHeld(persistenceHash);
    let releaseGate!: () => void;
    const released = new Promise<void>(resolve => { releaseGate = resolve; });
    let entered!: () => void;
    const acquired = new Promise<void>(resolve => { entered = resolve; });
    const settled = gate.runExclusive(persistenceHash, () => { entered(); return released; });
    // A gate that rejects before entering must not leave the launch hanging.
    await Promise.race([acquired, settled]);
    return new WorkspaceRemovalGateHold(releaseGate, settled.catch(() => undefined), contended);
  }

  async release(): Promise<void> {
    this.releaseGate();
    await this.settled;
  }
}

/**
 * Wiring the launcher reads on every launch and close. The gate defaults to
 * the shared main-process AgentWorkspaceRemovalGate, so a launch that runs
 * before the startup binding still serialises with the remover; tests swap it
 * with useRemovalGate. State lives on this instance, not in module scope.
 */
export class AgentContainerWakeBindings {
  private boundGate: AgentWorkspaceRemovalGatePort = AgentWorkspaceRemovalGateRegistry.shared();
  private boundBeforeStop?: ContainerBeforeStopHook;

  useRemovalGate(gate: AgentWorkspaceRemovalGatePort): void { this.boundGate = gate }
  useBeforeStopHook(hook: ContainerBeforeStopHook | undefined): void { this.boundBeforeStop = hook }

  get removalGate(): AgentWorkspaceRemovalGatePort { return this.boundGate }
  get beforeStopHook(): ContainerBeforeStopHook | undefined { return this.boundBeforeStop }
}

export const agentContainerWakeBindings = new AgentContainerWakeBindings();
