// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentWorkspaceRemovalGatePort } from '@pkg/agent/services/AgentWorkspaceRestoreTypes';

/** Who holds a persistence hash right now; used only for logging and skip reasons. */
export type AgentWorkspaceGateHolder = 'removal' | 'launch';

export type AgentWorkspaceGateAttempt<T> = { ran: true; value: T } | { ran: false; heldBy: AgentWorkspaceGateHolder };

/**
 * One main-process async gate per persistence hash. The prune pass holds it
 * across save -> verify -> record -> docker rm; the launcher (Story C) holds it
 * across find/resume/restore. A wake that arrives during a removal waits for it
 * to finish; a removal that finds a launch in progress skips that container.
 * Satisfies Story C's AgentWorkspaceRemovalGatePort (the holder argument is
 * optional and defaults to 'launch', which is what C's callers are).
 */
export class AgentWorkspaceRemovalGate implements AgentWorkspaceRemovalGatePort {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly holders = new Map<string, AgentWorkspaceGateHolder>();

  isHeld(persistenceHash: string): boolean {
    return this.tails.has(persistenceHash);
  }

  holder(persistenceHash: string): AgentWorkspaceGateHolder | undefined {
    return this.holders.get(persistenceHash);
  }

  /** Waits for any current holder, then runs `work` exclusively for this hash. */
  async runExclusive<T>(persistenceHash: string, work: () => Promise<T>, holder: AgentWorkspaceGateHolder = 'launch'): Promise<T> {
    const previous = this.tails.get(persistenceHash) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>(resolve => { release = resolve });
    const tail = previous.then(() => mine);
    this.tails.set(persistenceHash, tail);
    await previous;
    this.holders.set(persistenceHash, holder);
    try {
      return await work();
    } finally {
      this.holders.delete(persistenceHash);
      release();
      if (this.tails.get(persistenceHash) === tail) this.tails.delete(persistenceHash);
    }
  }

  /** Runs `work` only when nobody holds or waits on this hash; never queues. */
  async tryRunExclusive<T>(persistenceHash: string, work: () => Promise<T>, holder: AgentWorkspaceGateHolder = 'removal'): Promise<AgentWorkspaceGateAttempt<T>> {
    if (this.tails.has(persistenceHash)) return { ran: false, heldBy: this.holders.get(persistenceHash) ?? 'launch' };
    return { ran: true, value: await this.runExclusive(persistenceHash, work, holder) };
  }
}

/** Owns the single main-process gate shared by the prune pass and the launcher. */
export class AgentWorkspaceRemovalGateRegistry {
  private static readonly instance = new AgentWorkspaceRemovalGate();

  static shared(): AgentWorkspaceRemovalGate {
    return AgentWorkspaceRemovalGateRegistry.instance;
  }
}
