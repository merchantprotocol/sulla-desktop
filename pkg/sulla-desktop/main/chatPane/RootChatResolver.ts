// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface ParentThreadReader {
  taskForThread(threadId: string): Promise<{ parentThreadId?: string | null } | null>;
}

/** Why a thread's root chat could not be proven. */
export type RootChatFailure = 'no-thread' | 'cycle' | 'lookup-failed' | 'too-deep';

export type RootChatResolution =
  | { ok: true; rootThreadId: string; chain: string[] }
  | { ok: false; reason: RootChatFailure };

/**
 * Walks a thread's persisted job ancestry up to its root chat. The start is
 * the trusted invocation thread; every parent comes from the job store, never
 * from tool input, so an agent cannot aim a pane at a chat it doesn't belong to.
 *
 * The root is only reported when the whole chain was read: a thread with no
 * job record (or no parent) is the top. A cycle, a failed lookup or a chain
 * deeper than `maxDepth` fails closed instead of treating the last node read
 * as the root.
 */
export class RootChatResolver {
  constructor(private readonly tasks: ParentThreadReader, private readonly maxDepth = 16) {}

  async resolve(threadId: string): Promise<RootChatResolution> {
    const start = typeof threadId === 'string' ? threadId.trim() : '';
    if (!start) return { ok: false, reason: 'no-thread' };
    const chain = [start];
    let current = start;
    for (;;) {
      let task: { parentThreadId?: string | null } | null;
      try {
        task = await this.tasks.taskForThread(current);
      } catch {
        return { ok: false, reason: 'lookup-failed' };
      }
      const parent = typeof task?.parentThreadId === 'string' ? task.parentThreadId.trim() : '';
      if (!parent) return { ok: true, rootThreadId: current, chain };
      if (chain.includes(parent)) return { ok: false, reason: 'cycle' };
      if (chain.length > this.maxDepth) return { ok: false, reason: 'too-deep' };
      chain.push(parent);
      current = parent;
    }
  }
}
