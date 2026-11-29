// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface ParentThreadReader {
  taskForThread(threadId: string): Promise<{ parentThreadId?: string | null } | null>;
}

/**
 * Walks a thread's persisted job ancestry up to its root chat. The start is
 * the trusted invocation thread; every parent comes from the job store, never
 * from tool input, so an agent cannot aim a pane at a chat it doesn't belong to.
 */
export class RootChatResolver {
  constructor(private readonly tasks: ParentThreadReader, private readonly maxDepth = 16) {}

  /** [caller, parent, ..., root]. A lookup failure stops the climb rather than guessing. */
  async ancestry(threadId: string): Promise<string[]> {
    const start = threadId.trim();
    if (!start) return [];
    const chain = [start];
    let current = start;
    while (chain.length <= this.maxDepth) {
      let task: { parentThreadId?: string | null } | null;
      try {
        task = await this.tasks.taskForThread(current);
      } catch {
        break;
      }
      const parent = typeof task?.parentThreadId === 'string' ? task.parentThreadId.trim() : '';
      if (!parent || chain.includes(parent)) break;
      chain.push(parent);
      current = parent;
    }
    return chain;
  }

  async root(threadId: string): Promise<string> {
    const chain = await this.ancestry(threadId);
    return chain[chain.length - 1] ?? '';
  }
}
