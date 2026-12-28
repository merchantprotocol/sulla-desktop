// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerInventoryItem } from './AgentContainerPruneTypes';

/**
 * The live-runtime signals the "chats keep their Sulla tools after a reset" work (epic B) reads
 * to decide a chat or job is still live. The cleanup guard reads exactly these, never its own copy:
 * - `hasLiveLifecycle`: LauncherCapabilityLiveSet still holds this container's capability jti
 *   (its lifecycle is open, so its tokens still verify).
 * - `runtimeBound`: AgentContainerRuntimeRegistry.probe for the job or the thread (`undefined` while
 *   the registry is still rehydrating after an app start, which counts as live).
 * - `isRecovering`: ActiveContainerRecoveryRegistry (a first launch, wake or mid-turn rebuild is in flight).
 * - `isExecutionOwned`: BackendGraphWebSocketService.isThreadOwnedForCleanup (a turn is running or
 *   queued for readiness, a completion wake or handoff is in flight, or a runner owns the thread;
 *   owned whenever the service is not initialized yet).
 */
export interface AgentContainerOwnerLivenessSources {
  hasLiveLifecycle(capabilityJti: string): boolean;
  /** Exactly one of `jobId` / `threadId` is set per call; an empty probe would match every binding. */
  runtimeBound(owner: { jobId: string } | { threadId: string }): boolean | undefined;
  isRecovering(threadId: string): boolean;
  isExecutionOwned(threadId: string): Promise<boolean> | boolean;
}

export type AgentContainerOwnerLiveness =
  | { live: true; reason: 'lifecycle-live' | 'runtime-bound' | 'runtime-rehydrating' | 'recovering' | 'execution-owned' | 'liveness-unreadable' | 'owner-unknown' }
  | { live: false };

/**
 * R0: a live chat's or job's container is never removed by any cleanup (low disk, timer, startup).
 * Every prune decision and every under-gate recheck reads this guard first, so a container whose
 * owner is live is kept whatever its durable status, age, mode or supersession says. A container
 * that exited during a restart while its thread is still running a turn or rebuilding is live
 * here. Any source that throws counts as live (fail closed), and so does a container whose owner
 * the guard cannot name: not-live is only ever a proven answer.
 */
export class AgentContainerOwnerLivenessGuard {
  constructor(private readonly sources: AgentContainerOwnerLivenessSources) {}

  async check(container: AgentContainerInventoryItem): Promise<AgentContainerOwnerLiveness> {
    const jti = container.labels['com.sulla.capability-jti'];
    const jobId = container.labels['com.sulla.job-id']?.trim() || undefined;
    const threadIds = this.threadIdsOf(container, jobId);
    try {
      if (jti && this.sources.hasLiveLifecycle(jti)) return { live: true, reason: 'lifecycle-live' };
      if (!jobId && threadIds.length === 0) return { live: true, reason: 'owner-unknown' };
      // Every key, before anything else: a legacy or thread-less job container is still bound by its job id.
      const probes = [
        ...(jobId ? [this.sources.runtimeBound({ jobId })] : []),
        ...threadIds.map(threadId => this.sources.runtimeBound({ threadId })),
      ];
      if (probes.includes(undefined)) return { live: true, reason: 'runtime-rehydrating' };
      if (probes.includes(true)) return { live: true, reason: 'runtime-bound' };
      for (const threadId of threadIds) {
        if (this.sources.isRecovering(threadId)) return { live: true, reason: 'recovering' };
        if (await this.sources.isExecutionOwned(threadId)) return { live: true, reason: 'execution-owned' };
      }
    } catch {
      return { live: true, reason: 'liveness-unreadable' };
    }

    return { live: false };
  }

  /**
   * Every thread that may own the container: the thread label and `<thread>` from a chat
   * container's `chat-<thread>` job id. When the two disagree both are checked, so a mislabelled
   * container is not-live only when neither thread is live.
   */
  private threadIdsOf(container: AgentContainerInventoryItem, jobId: string | undefined): string[] {
    const labelled = container.labels['com.sulla.thread-id']?.trim();
    const fromJob = jobId?.startsWith('chat-') ? jobId.slice('chat-'.length) : '';

    return [...new Set([labelled, fromJob].filter((thread): thread is string => Boolean(thread)))];
  }
}
