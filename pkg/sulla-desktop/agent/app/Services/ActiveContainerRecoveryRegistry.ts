// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Tracks delegated threads currently executing a mid-turn container lifecycle rebuild.
 *
 * AgentLivenessReconciler checks this before flagging a container-backed task stranded so a
 * live recovery pass (which closes the dead container and starts a fresh run) never races
 * against the periodic liveness sweep.
 */
export class ActiveContainerRecoveryRegistry {
  static readonly shared = new ActiveContainerRecoveryRegistry();

  private readonly activeCounts = new Map<string, number>();

  /** Mark `threadId` as actively recovering for the duration of `action`. */
  async track<T>(threadId: string | undefined, action: () => Promise<T>): Promise<T> {
    const key = threadId?.trim();
    if (!key) return action();
    this.activeCounts.set(key, (this.activeCounts.get(key) ?? 0) + 1);
    try {
      return await action();
    } finally {
      const remaining = (this.activeCounts.get(key) ?? 0) - 1;
      if (remaining <= 0) this.activeCounts.delete(key);
      else this.activeCounts.set(key, remaining);
    }
  }

  /** True while at least one container lifecycle rebuild is in flight for `threadId`. */
  isRecovering(threadId: string | undefined): boolean {
    const key = threadId?.trim();
    return Boolean(key && (this.activeCounts.get(key) ?? 0) > 0);
  }
}
