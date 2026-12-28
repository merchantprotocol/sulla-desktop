// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Serialises this process's writers of one conversation thread before they
 * take a pooled Postgres connection.
 *
 * Every writer still takes `pg_advisory_xact_lock('conv-thread:' || key)`
 * inside its transaction (that lock is the cross-process arbiter). Queueing
 * here first means same-process writers wait in Node instead of holding a
 * pool connection while blocked on the advisory lock, so the lock is only
 * ever contended by another process.
 *
 * Tasks are registered synchronously against every key they name, so each
 * task only waits on tasks registered before it: multi-key tasks cannot
 * deadlock and same-key tasks run strictly in arrival order (FIFO).
 */
export class ConversationThreadWriteQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(keys: readonly string[], task: () => Promise<T>): Promise<T> {
    const unique = [...new Set(keys.filter(key => typeof key === 'string' && key.length > 0))];
    // A failed earlier write must not block or fail the writers queued behind it.
    const previous = unique.map(key => (this.tails.get(key) ?? Promise.resolve()).catch(() => undefined));
    const result = Promise.all(previous).then(task);
    for (const key of unique) this.tails.set(key, result);
    const release = () => {
      for (const key of unique) if (this.tails.get(key) === result) this.tails.delete(key);
    };
    void result.then(release, release);
    return result;
  }

  /** The most recently queued write for `key` (rejects when that write fails), or undefined when idle. */
  pending(key: string): Promise<unknown> | undefined {
    return this.tails.get(key);
  }

  /** True while `write` is still the newest queued write for `key`. */
  isLatest(key: string, write: Promise<unknown>): boolean {
    return this.tails.get(key) === write;
  }
}
