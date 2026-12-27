// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerCleanupReceipt, AgentContainerLifecycle } from './AgentContainerLauncher';

/**
 * Releases an idle-prone container while a task is durably parked and recreates it on wake.
 * Stopping goes through the launcher's close, whose before-stop hook deletes the container's
 * deps/build output (C2) and records its git state, so a parked worker holds no heavy files.
 */
export class ParkedContainerLifecycle {
  /** Settlements that park the task: a timed/decision wait and waiting on child agents both release the container. */
  private static readonly RELEASING_SETTLEMENTS: ReadonlySet<string> = new Set(['wait_park', 'child_park']);

  private current?: AgentContainerLifecycle;
  constructor(initial: AgentContainerLifecycle, private readonly factory: () => Promise<AgentContainerLifecycle>) {
    this.current = initial;
  }

  /** The live lifecycle's mode; `undefined` while parked (close is then a no-op). */
  get workspaceMode(): AgentContainerLifecycle['workspaceMode'] {
    return this.current?.workspaceMode;
  }

  execute<T>(action: () => T): T {
    if (!this.current) throw new Error('Cannot execute a parked container lifecycle before resume.');
    return this.current.execute(action);
  }

  async park(): Promise<void> {
    if (!this.current) return;
    await this.current.close('delegated-task-parked', 'ParkedContainerLifecycle.park');
    this.current = undefined;
  }

  async resume(): Promise<void> {
    if (!this.current) this.current = await this.factory();
  }

  static releasesContainer(settlement: string): boolean {
    return ParkedContainerLifecycle.RELEASING_SETTLEMENTS.has(settlement);
  }

  /** Parks (stops) the container when this settlement parks the task; other settlements keep it. */
  async parkFor(settlement: string): Promise<void> {
    if (ParkedContainerLifecycle.releasesContainer(settlement)) await this.park();
  }

  /** Recreates the container after a wake from a settlement that released it. */
  async resumeFor(settlement: string): Promise<void> {
    if (ParkedContainerLifecycle.releasesContainer(settlement)) await this.resume();
  }

  async close(reason: string): Promise<AgentContainerCleanupReceipt | undefined> {
    return this.current?.close(reason, 'ParkedContainerLifecycle.close');
  }
}
