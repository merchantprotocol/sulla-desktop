// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Tracks delegated threads currently booting, resuming, or rebuilding a container lifecycle.
 *
 * AgentLivenessReconciler checks this before flagging a container-backed task stranded so
 * first launches, park-to-running wakes, and mid-turn recovery passes never race against
 * the periodic liveness sweep.
 */
export class ActiveContainerRecoveryRegistry {
  static readonly shared = new ActiveContainerRecoveryRegistry();

  private readonly activeCounts = new Map<string, number>();

  /**
   * Acquire a reference-counted boot/recovery hold for `threadId`.
   * The returned release function is idempotent and must always be called in a `finally` block.
   */
  begin(threadId: string | undefined): () => void {
    const key = threadId?.trim();
    if (!key) return () => {};
    this.activeCounts.set(key, (this.activeCounts.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.activeCounts.get(key) ?? 0) - 1;
      if (remaining <= 0) this.activeCounts.delete(key);
      else this.activeCounts.set(key, remaining);
    };
  }

  /** Mark `threadId` as actively booting/recovering for the duration of `action`. */
  async track<T>(threadId: string | undefined, action: () => Promise<T>): Promise<T> {
    const release = this.begin(threadId);
    try {
      return await action();
    } finally {
      release();
    }
  }

  /** True while at least one container lifecycle boot/rebuild is in flight for `threadId`. */
  isRecovering(threadId: string | undefined): boolean {
    const key = threadId?.trim();
    return Boolean(key && (this.activeCounts.get(key) ?? 0) > 0);
  }
}
