// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Reads what an agent container's `com.sulla.job-id` label says about its owner.
 * - `chat-<thread>`: a top-level chat thread's container (removed only once idle
 *   or superseded; see AgentContainerLifecyclePolicy).
 * - `chat-spawn-<rest>`: a spawned tab lead. Its thread `spawn-<rest>` belongs to
 *   a durable delegated task, so its container follows that job's state.
 * - anything else: a delegated job id.
 */
export class AgentContainerJobIdentity {
  private static readonly CHAT_PREFIX = 'chat-';
  private static readonly SPAWNED_TAB_PREFIX = 'chat-spawn-';

  constructor(private readonly jobId: string | undefined) {}

  /** The spawned tab lead's thread id (`spawn-...`), or undefined when this is not a spawned tab. */
  spawnedTabThreadId(): string | undefined {
    const jobId = this.jobId ?? '';
    if (!jobId.startsWith(AgentContainerJobIdentity.SPAWNED_TAB_PREFIX)) return undefined;
    const threadId = jobId.slice(AgentContainerJobIdentity.CHAT_PREFIX.length);

    return threadId.length > 'spawn-'.length ? threadId : undefined;
  }

  /** A top-level chat thread container (spawned tab leads excluded). */
  isPlainChat(): boolean {
    return (this.jobId ?? '').startsWith(AgentContainerJobIdentity.CHAT_PREFIX) && this.spawnedTabThreadId() === undefined;
  }
}
