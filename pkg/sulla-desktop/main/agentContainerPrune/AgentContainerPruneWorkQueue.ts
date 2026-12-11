// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Runs work items with at most `concurrency` in flight; stops taking new items once `shouldContinue` is false. */
export class AgentContainerPruneWorkQueue {
  constructor(private readonly concurrency: number) {}

  async run<T>(items: readonly T[], work: (item: T) => Promise<void>, shouldContinue: () => boolean = () => true): Promise<void> {
    let next = 0;
    const width = Math.max(1, Math.min(Math.floor(this.concurrency) || 1, items.length));
    const lane = async(): Promise<void> => {
      while (next < items.length && shouldContinue()) {
        const item = items[next++];
        await work(item);
      }
    };
    await Promise.all(Array.from({ length: width }, () => lane()));
  }
}
