// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Per-target async lock held as instance state. Serializes concurrent publishes
 * targeting the same Playbook file or chat artifact so two agents publishing
 * the same Playbook at once never interleave reads and writes.
 */
export class PlaybookTargetLock {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(targetKey: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(targetKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const nextTail = previous.catch(() => undefined).then(() => gate);
    this.tails.set(targetKey, nextTail);

    await previous.catch(() => undefined);
    try {
      return await work();
    } finally {
      release();
      if (this.tails.get(targetKey) === nextTail) {
        this.tails.delete(targetKey);
      }
    }
  }
}

export const sharedPlaybookTargetLock = new PlaybookTargetLock();
