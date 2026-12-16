// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentWorkspaceRemovalGatePort, ContainerBeforeStopHook } from './AgentContainerWakeTypes';

/** In-process per-hash gate used until the shared AgentWorkspaceRemovalGate is bound. Same semantics. */
export class InProcessWorkspaceRemovalGate implements AgentWorkspaceRemovalGatePort {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly holders = new Map<string, number>();

  async runExclusive<T>(persistenceHash: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(persistenceHash) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.tails.set(persistenceHash, tail);
    this.holders.set(persistenceHash, (this.holders.get(persistenceHash) ?? 0) + 1);
    try {
      await previous;
      return await fn();
    } finally {
      release();
      const remaining = (this.holders.get(persistenceHash) ?? 1) - 1;
      if (remaining > 0) this.holders.set(persistenceHash, remaining);
      else this.holders.delete(persistenceHash);
      if (this.tails.get(persistenceHash) === tail) this.tails.delete(persistenceHash);
    }
  }

  isHeld(persistenceHash: string): boolean {
    return (this.holders.get(persistenceHash) ?? 0) > 0;
  }
}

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
 * Wiring the launcher reads on every launch and close. The service
 * registrations bind the shared removal gate and the before-stop hook once at
 * startup; state lives on this instance, not in module scope.
 */
export class AgentContainerWakeBindings {
  private boundGate: AgentWorkspaceRemovalGatePort = new InProcessWorkspaceRemovalGate();
  private boundBeforeStop?: ContainerBeforeStopHook;

  useRemovalGate(gate: AgentWorkspaceRemovalGatePort): void { this.boundGate = gate }
  useBeforeStopHook(hook: ContainerBeforeStopHook | undefined): void { this.boundBeforeStop = hook }

  get removalGate(): AgentWorkspaceRemovalGatePort { return this.boundGate }
  get beforeStopHook(): ContainerBeforeStopHook | undefined { return this.boundBeforeStop }
}

export const agentContainerWakeBindings = new AgentContainerWakeBindings();
